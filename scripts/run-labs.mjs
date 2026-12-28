// Concurrent Vocareum lab runner (labs + activities).
//
// Directive: no provisioning work. Per lab -> open the workbench, Start Lab,
// wait until the sandbox reports READY, Submit, confirm, then End Lab and exit.
// Several labs run at once so the waiting overlaps.
//
// Readiness is read from Vocareum's own endpoint, not from the DOM:
//   GET /util/vcput.php?a=labready&stepid=..  ->  "Lab status: ready"
// The credentials endpoint (a=getaws) publishes AWS keys BEFORE the VM is up,
// so it must NOT be used as the ready signal: submitting then answers
// "The lab is still Loading. Please wait until the Lab is Ready."
//
// Submit is a POST to a=submitAssignmentStep whose JSON reply says whether it
// worked, so a "still loading" reply is retried instead of being swallowed.
//
// Controls on the editor page: #startawslab, #endawslab, #btn-submitasn.
// Every worker owns one popup and one stepid, so no worker can touch
// another's lab.
//
// Canvas is the truth: a lab counts only when it has a positive score.
//
// Usage:
//   CCET_STATE=... CCET_COURSE_ID=... LAB_CONCURRENCY=3 LAB_KIND=lab \
//   CCET_TAG=a1 node run-vocab-conc.mjs
import fs from 'fs';
import { launch, closeBrowser } from './browser.mjs';
import { isSubmitted, isScored, isReadyToSubmit, needsLabWork, unscoredTouched, provisioningTracker, classifyLabResponse, checkProvisioning } from './lab-status.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = process.env;

const statePath = env.CCET_STATE;
const courseId = Number(env.CCET_COURSE_ID);
const concurrency = Math.max(1, Number(env.LAB_CONCURRENCY || 3));
const limit = Number(env.LAB_LIMIT || 0);
const offset = Number(env.LAB_OFFSET || 0);
const kind = env.LAB_KIND || 'both';
const assignmentId = Number(env.LAB_ASSIGNMENT_ID || 0);
const tag = env.CCET_TAG || process.argv[2] || '';
const readyTimeout = Number(env.LAB_READY_TIMEOUT || 900000);
const launchSpacingMs = Math.max(0, Number(env.LAB_LAUNCH_SPACING_MS || 5000));
// How long to wait for Canvas to show the submission. Vocareum already
// answered success:true, so this is a short confirmation, not the gate.
const canvasWaitMs = Number(env.LAB_CANVAS_WAIT || 45000);
// A lab can be submitted to Vocareum and yet never carry a score ("Total score
// -/1 submission" on the Grades tab): the submission landed but the grade
// passback did not. LAB_FORCE_RESUBMIT makes the runner drive such a lab a
// second time instead of skipping it as already-submitted.
const forceResubmit = env.LAB_FORCE_RESUBMIT === '1';
// This opt-in exception is for the known SageMaker sandbox provisioning
// outage. Every other lab and activity remains in scope.
const ignoreSageMaker = env.LAB_IGNORE_SAGEMAKER === '1';
const isSageMakerTrainingLab = (name) =>
  /^316-\[AI\]-Lab- Amazon SageMaker - Training a machine-learning model$/i.test(name || '');

if (!statePath || !fs.existsSync(statePath) || !Number.isInteger(courseId) || courseId <= 0) {
  console.error('Set CCET_STATE and CCET_COURSE_ID.');
  process.exit(2);
}

const log = (o) => console.log(JSON.stringify(o));

/** A one-shot signal an event listener can fire to wake a waiting loop. */
function signal() {
  let fire;
  const promise = new Promise((resolve) => { fire = resolve; });
  return { promise, fire: () => fire() };
}

/** Bound any browser call so a wedged CDP command cannot stall a worker. */
function withTimeout(promise, ms, fallback = null) {
  let timer;
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), guard])
    .finally(() => clearTimeout(timer));
}

const closePage = (page) => page && !page.isClosed()
  ? withTimeout(page.close().catch(() => {}), 5000, null)
  : Promise.resolve();

// A stray rejection must never take a whole batch down.
process.on('unhandledRejection', (e) => {
  console.log(JSON.stringify({ event: 'unhandled-rejection', error: String(e).slice(0, 200) }));
});

/** Canvas JSON read with a bounded request and a couple of retries. */
async function canvasJson(context, url) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await context.request.get(url, { timeout: 30000 });
      if (r.status() === 401) throw Error('SESSION_EXPIRED');
      if (!r.ok()) throw Error(`Canvas HTTP ${r.status()}`);
      return { json: await r.json(), link: r.headers()['link'] || '' };
    } catch (e) {
      if (String(e).includes('SESSION_EXPIRED')) throw e;
      last = e;
      if (attempt < 3) await sleep(1000 * attempt);
    }
  }
  throw last;
}

async function allAssignments(context) {
  const origin = 'https://awsrestart.instructure.com';
  let url = `${origin}/api/v1/courses/${courseId}/assignments?per_page=100&include[]=submission`;
  const all = [];
  while (url) {
    // Canvas JSON is read through the context's request client, not an
    // in-page fetch: Blood Browser's pre-alpha fetch can stall on large
    // Canvas payloads, while the CDP cookie jar is shared either way.
    const { json, link } = await canvasJson(context, url);
    all.push(...json);
    url = (link.match(/<([^>]+)>; rel="next"/) || [])[1];
  }
  return all.map((a) => ({
    id: a.id,
    name: a.name,
    tool: (a.external_tool_tag_attributes || {}).url || '',
    submission: a.submission && {
      workflow_state: a.submission.workflow_state,
      score: a.submission.score,
      submitted_at: a.submission.submitted_at,
    },
  }));
}

async function submission(context, id) {
  const origin = 'https://awsrestart.instructure.com';
  const { json } = await canvasJson(context,
    `${origin}/api/v1/courses/${courseId}/assignments/${id}?include[]=submission`);
  const s = json.submission || {};
  return { workflow_state: s.workflow_state, submitted_at: s.submitted_at, score: s.score };
}

const scopeOf = (url) => ({
  asnid: (url.match(/asnid=(\d+)/) || [])[1] || null,
  stepid: (url.match(/stepid=(\d+)/) || [])[1] || null,
});

/** Frames of THIS lab only: its own popup. */
function ownFrames(popup) {
  const out = [];
  try { for (const f of popup.frames()) out.push(f); } catch { /* */ }
  return out;
}

/**
 * The lab's own state, from Vocareum's endpoints.
 *  ready        - labready says "Lab status: ready" and the session is alive
 *  starting     - the sandbox is still being created
 *  not-started  - no session yet
 *  ended        - a session existed but is gone
 *  session-lost - another launch clobbered our Vocareum session
 */
async function labState(popup, scope) {
  const stepid = scope.stepid;
  if (!stepid) return { state: 'unknown', raw: '' };
  for (const f of ownFrames(popup)) {
    // Both probes are independent (Promise.all) and each fetch is capped:
    // an in-page fetch inside Blood Browser can otherwise stall forever and
    // hang the ready loop past its deadline.
    const r = await withTimeout(f.evaluate(async (sid) => {
      const get = async (a) => {
        try {
          const res = await fetch(`/util/vcput.php?a=${a}&stepid=${sid}&version=0&mode=s&type=1`,
            { credentials: 'include', signal: AbortSignal.timeout(8000) });
          return (await res.text()).replace(/\s+/g, ' ').slice(0, 320);
        } catch (e) { return 'ERR ' + String(e).slice(0, 100); }
      };
      const [labready, getaws] = await Promise.all([get('labready'), get('getaws')]);
      return { labready, getaws };
    }, stepid), 12000, null);
    if (!r || r.labready === undefined) continue;
    return classifyLabResponse(r.labready, r.getaws);
  }
  return { state: 'unknown', raw: '' };
}

/** Click a visible, enabled control by id inside this lab via its DOM handler. */
async function clickOwn(popup, selector, textRe) {
  const spec = {
    selector,
    source: textRe ? textRe.source : '',
    flags: textRe ? textRe.flags : '',
  };
  for (const f of ownFrames(popup)) {
    // A DOM click skips Playwright's actionability wait: workbench buttons
    // animate/are overlapped, and locator.click() burned its full timeout
    // before the same click succeeded through the fallback.
    const clicked = await withTimeout(f.evaluate(({ selector, source, flags }) => {
      const re = source ? new RegExp(source, flags) : null;
      for (const node of document.querySelectorAll(selector)) {
        if (node.disabled || node.getAttribute('aria-disabled') === 'true') continue;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (re && !re.test((node.innerText || node.textContent || '').trim())) continue;
        node.scrollIntoView({ block: 'center', inline: 'center' });
        node.click();
        return true;
      }
      return false;
    }, spec), 8000, false);
    if (clicked) return true;
  }
  return false;
}

/** Text-driven click. The label is the element's own text only. */
async function clickByText(popup, re) {
  const spec = { source: re.source, flags: re.flags };
  for (const f of ownFrames(popup)) {
    const hit = await withTimeout(f.evaluate(({ source, flags }) => {
      const r = new RegExp(source, flags);
      const els = [...document.querySelectorAll('a, button, input[type=button], input[type=submit], div[id]')];
      const e = els.find((x) => {
        if (x.disabled || x.getAttribute('aria-disabled') === 'true') return false;
        const rect = x.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
        const t = ((x.textContent || '') + ' ' + (x.value || '')).replace(/\s+/g, ' ').trim();
        return t.length > 0 && t.length < 60 && r.test(t);
      });
      if (!e) return null;
      const tag = `${e.tagName}#${e.id || ''}`;
      e.click();
      return tag;
    }, spec), 8000, null);
    if (hit) return hit;
  }
  return null;
}

/** Call a page function if it exists, else click its element. */
async function invoke(popup, fnName, selector, args = []) {
  for (const f of ownFrames(popup)) {
    const r = await withTimeout(f.evaluate(({ fnName, args, selector }) => {
      if (typeof window[fnName] === 'function') {
        try { window[fnName](...args); return `fn:${fnName}`; } catch (e) { return 'err:' + String(e).slice(0, 80); }
      }
      const el = document.querySelector(selector);
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
      el.click();
      return `el:${selector}`;
    }, { fnName, args, selector }), 8000, null);
    if (r && !r.startsWith('err:')) return r;
  }
  return null;
}

/**
 * The submit / end-lab confirmation is a bootbox that only appears after a
 * round-trip, so WAIT for its "Yes" button (data-handler="0") instead of
 * checking once.
 */
async function confirmDialog(popup, waitMs = 30000, answered = () => false) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (answered()) return 'answered-without-dialog';
    for (const f of ownFrames(popup)) {
      const hit = await withTimeout(f.evaluate(() => {
        const nodes = [...document.querySelectorAll(
          '.bootbox a[data-handler="0"], .bootbox .modal-footer a[data-handler="0"], .bootbox a.vocbtn-action, a[data-handler="0"], a.vocbtn-action'
        )];
        for (const node of nodes) {
          const rect = node.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          const t = (node.innerText || '').replace(/\s+/g, ' ').trim();
          const isYes = node.matches('.bootbox a[data-handler="0"], .bootbox .modal-footer a[data-handler="0"]')
            || /^(yes|ok|submit|confirm)$/i.test(t);
          if (!isYes) continue;
          node.click();
          return node.closest('.bootbox') ? 'bootbox-yes' : `text:${t}`;
        }
        return null;
      }), 5000, null);
      if (hit) return hit;
    }
    await sleep(400);
  }
  return null;
}

/** Close the Start Lab progress modal and friends; they sit over the buttons. */
async function dismissOverlays(popup) {
  for (const f of ownFrames(popup)) {
    const closed = await withTimeout(f.evaluate(() => {
      const modals = [...document.querySelectorAll('.modal')].filter(
        (m) => m.offsetParent !== null && !m.classList.contains('bootbox'));
      let n = 0;
      for (const m of modals) {
        const c = m.querySelector('.close, .btn-close, [data-dismiss="modal"]');
        if (c) { c.click(); n++; }
      }
      return n;
    }), 5000, 0);
    if (closed) return closed;
  }
  return 0;
}

async function dismissStateModal(popup) {
  for (const f of ownFrames(popup)) {
    const clicked = await withTimeout(f.evaluate(() => {
      const ok = document.querySelector('#clabsStateModal_ok');
      if (!ok) return false;
      const rect = ok.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
      ok.click();
      return true;
    }), 5000, false);
    if (clicked) return true;
  }
  return false;
}

/**
 * Open the lab's workbench popup. LTI login is serialized across workers;
 * independent browser contexts isolate the resulting Vocareum sessions.
 */
async function openPopup(canvas) {
  let lastUrl = '';
  let launchError = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    // Keep the slot until the LTI exchange reaches a workbench (or fails).
    // Merely spacing the clicks still allowed many simultaneous Vocareum
    // logins, which redirected the popups to signup.php?form=login.
    const releaseLaunch = await reserveLaunchSlot();
    try {
    const popupPromise = canvas.waitForEvent('popup', { timeout: 20000 });
    // If the click below fails, this promise is never awaited and would reject
    // later as an unhandled rejection, taking the whole runner down.
    popupPromise.catch(() => {});
    let clicked = false;
    for (const selector of ['iframe[src*="tool_launch"]', 'iframe[data-testid="lti-external-tool"]']) {
      try {
        const button = canvas.frameLocator(selector)
          .getByRole('button', { name: /^Load .* in a new window$/ });
        await button.click({ timeout: 12000, noWaitAfter: true });
        clicked = true;
        break;
      } catch (e) {
        launchError = `${selector}: ${String(e).split('\n')[0].slice(0, 120)}`;
      }
    }
    if (!clicked) { await sleep(1000 + attempt * 1000); continue; }
    const popup = await popupPromise.catch(() => null);
    if (!popup) { launchError = 'launch button clicked but no popup opened'; continue; }
    popup.on('dialog', async (d) => { await d.accept().catch(() => {}); });
    // A first-time learner may be redirected to Vocareum Terms of Use. The
    // workbench shell can have an empty body, so inspect navigation rather
    // than waiting two minutes for body text that may never arrive.
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      lastUrl = popup.url();
      if (/terms_new/i.test(lastUrl)) {
        if (env.LAB_AGREE_TERMS !== '1') {
          await closePage(popup);
          throw Error('Vocareum Terms of Use requires LAB_AGREE_TERMS=1');
        }
        // Vocareum's button is visible in the DOM but omitted from the
        // accessibility tree for some learners; getByRole() returns zero.
        const agree = popup.locator('button').filter({ hasText: /^I Agree$/i }).first();
        if (await agree.isVisible().catch(() => false)) {
          await agree.click({ timeout: 15000 });
          log({ event: 'vocareum-terms-accepted', tag });
          await sleep(1000);
          continue;
        }
      }
      if (/stepid=/.test(lastUrl)) {
        await sleep(2000); // catch a delayed redirect to the terms page
        if (/stepid=/.test(popup.url())) return popup;
      }
      if (/signup\.php|form=login/i.test(lastUrl)) {
        log({ event: 'vocareum-auth-redirect', tag, attempt: attempt + 1 });
        break;
      }
      await sleep(500);
    }
    await closePage(popup);
    await sleep(3000 + attempt * 4000);
    } finally {
      releaseLaunch();
    }
  }
  const locked = await canvas.getByText(/currently unavailable because you have not yet completed prerequisites/i)
    .first().isVisible().catch(() => false);
  if (locked) throw Error('PREREQUISITES_LOCKED: complete the AWS re/Start Launch module first');
  throw Error(`popup never reached the workbench; ${lastUrl ? `last URL ${lastUrl.slice(0, 180)}` : `launch failure ${launchError}`}`);
}

// Serialize only the short LTI exchange, not sandbox startup or submission.
let launchSlots = Promise.resolve();
let lastLaunchAt = 0;
async function reserveLaunchSlot() {
  const previous = launchSlots;
  let release;
  launchSlots = new Promise((resolve) => { release = resolve; });
  await previous;
  await sleep(Math.max(0, lastLaunchAt + launchSpacingMs - Date.now()));
  lastLaunchAt = Date.now();
  return release;
}

async function runOne(context, verifier, assignment) {
  const { id, name } = assignment;
  let canvas = null;
  let popup = null;
  const t0 = Date.now();
  const notes = [];
  const V = { submitOk: null, submitMsg: '', submitAt: 0, signal: null };
  try {
    canvas = await context.newPage();
    await canvas.goto(`https://awsrestart.instructure.com/courses/${courseId}/assignments/${id}`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    // A course-wide intake prerequisite can lock every lab. Detect that
    // before spending minutes retrying a launch button that does not exist.
    const locked = canvas.getByText(/currently unavailable because you have not yet completed prerequisites/i);
    if (await locked.first().isVisible().catch(() => false)) {
      throw Error('PREREQUISITES_LOCKED: complete the AWS re/Start Launch module first');
    }

    const before = await submission(context, id).catch(async (e) => {
      if (String(e).includes('SESSION_EXPIRED')) {
        await relogin(context);
        await canvas.goto(`https://awsrestart.instructure.com/courses/${courseId}/assignments/${id}`,
          { waitUntil: 'domcontentloaded', timeout: 60000 });
        return submission(context, id);
      }
      throw e;
    });
    if (isScored(before)) return { name, id, status: 'already-scored', score: before.score };
    // A Canvas submission without a score is not finished. It can be a
    // previous Vocareum attempt whose grade never passed back to Canvas.
    if (isSubmitted(before)) notes.push(forceResubmit ? 'force-resubmit' : 'ungraded-resubmit');
    // A lab that is already in "submitted" but never graded (no score) is NOT
    // done: Vocareum only sends the grade when the lab is started and the
    // submit is accepted. The pre-existing submission must therefore never be
    // read as success, otherwise the runner stops before the lab is started
    // and the grade never arrives. Success = a score, or a NEW attempt.
    const beforeAt = before?.submitted_at || null;
    const confirmed = (s) => isScored(s) || !!(s && s.submitted_at && s.submitted_at !== beforeAt);

    popup = await openPopup(canvas);
    const listenSubmit = (p) => p.on('response', async (r) => {
      if (/submitAssignmentStep/i.test(r.url())) {
        let b = '';
        try { b = (await r.text()).replace(/\s+/g, ' ').slice(0, 240); } catch { /* */ }
        try {
          const j = JSON.parse(b);
          V.submitOk = j.success === true || j.success === 'true';
          V.submitMsg = String(j.msg || '').slice(0, 160);
        } catch {
          V.submitOk = /"success"\s*:\s*true/i.test(b);
          V.submitMsg = b.slice(0, 160);
        }
        V.submitAt = Date.now();
        V.signal?.fire();
        log({ event: 'vocareum', id, submit: V.submitOk, msg: V.submitMsg });
      }
    });
    listenSubmit(popup);
    await sleep(1500);

    let scope = scopeOf(popup.url());
    if (!scope.stepid) throw Error(`no stepid in ${popup.url()}`);

    // Some labs (the PF "Practitioner Fundamentals" ones) have no sandbox at
    // all: no Start Lab button and labready stays "not started" forever.
    // Those are submitted directly.
    //
    // The editor page renders late, so a single check can miss a Start button
    // that is about to appear and misread a sandbox lab as a doc-lab. Poll for
    // it instead, and correct the decision later if Vocareum answers that the
    // lab must be started before it can be submitted.
    const waitControls = async () => {
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const found = await Promise.all(ownFrames(popup).map((f) => withTimeout(f.evaluate(() => ({
          start: !!document.querySelector('#startawslab, #launchclabsbtn'),
          submit: !!document.querySelector('#btn-submitasn'),
        })), 5000, { start: false, submit: false })));
        const start = found.some((x) => x?.start);
        const submit = found.some((x) => x?.submit);
        if (start || submit) return { start, submit };
        await sleep(1000);
      }
      return { start: false, submit: false };
    };
    let controls = await waitControls();
    for (let retry = 0; retry < 2 && !controls.start && !controls.submit; retry++) {
      const frames = await Promise.all(ownFrames(popup).map(async f => ({
        url: f.url().split('?')[0],
        controls: await withTimeout(f.evaluate(() => [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a')]
          .filter(x => x.getClientRects().length)
          .map(x => ({ id: x.id || '', label: (x.innerText || x.value || '').trim().slice(0, 50) }))
          .filter(x => x.id || /start|submit|lab|assignment/i.test(x.label))
          .slice(0, 15)), 5000, []),
      })));
      log({ event: 'workbench-controls-missing', tag, id, retry: retry + 1, frames });
      await closePage(popup);
      popup = await openPopup(canvas);
      listenSubmit(popup);
      scope = scopeOf(popup.url());
      controls = await waitControls();
    }
    if (!controls.start && !controls.submit) throw Error('workbench controls unavailable after relaunch');
    let docLab = !controls.start;
    if (docLab) notes.push('doc-lab');

    // --- start ---
    // Vocareum's sandbox pool refuses a creation request now and then
    // (CREATE_FAILED), and a sandbox can also sit in "starting" forever. A
    // retry costs one browser, not one CI job, so the start is attempted again
    // in-process before the run gives up on the lab.
    const startAttempts = Math.max(1, Number(env.LAB_START_ATTEMPTS || 3));
    let st = await labState(popup, scope);
    let ready = docLab;
    for (let startTry = 1; startTry <= startAttempts && !ready; startTry++) {
      try {
        if (!docLab && st.state !== 'ready') {
          // The DOM button is the real user path; calling the JS handler alone can
          // be a no-op while the workbench shell is still rendering.
          const hit = await clickOwn(popup, '#startawslab')
            || await invoke(popup, 'startawslab', '#startawslab', [1])
            || await clickOwn(popup, '#launchclabsbtn')
            || await clickByText(popup, /start\s*lab/i);
          notes.push(`start:${hit || 'none'}`);
          if (hit) { await sleep(2000); await confirmDialog(popup, 8000); await dismissOverlays(popup); }
        }

        // --- wait until the sandbox is ready ---
        const begin = Date.now();
        let lastState = '';
        let lastKick = 0;
        let sawCreating = false;
        let failedStarts = 0;
        const provisioning = provisioningTracker();
        while (!docLab && Date.now() - begin < readyTimeout) {
          st = await labState(popup, scope);
          if (st.state !== lastState) {
            log({ event: 'status', tag, name, state: st.state, raw: st.raw });
            lastState = st.state;
          }
          if (isReadyToSubmit(st)) { ready = true; break; }
          // Vocareum refuses a sandbox creation now and then and answers
          // CREATE_FAILED. Another Start Lab click in the same workbench asks
          // for a new sandbox, and that is what made this lab pass before the
          // fail-fast change: do not give up on the first refusal.
          if (st.state === 'failed') {
            // Count actual retry clicks, not repeated polls of one stale
            // CREATE_FAILED response. The old loop exhausted its three-start
            // budget in 45 seconds while making only one retry click.
            if (Date.now() - lastKick > 60000) {
              if (failedStarts >= startAttempts - 1) {
                throw Error('sandbox provisioning failed: ' + st.raw);
              }
              failedStarts++;
              lastKick = Date.now();
              notes.push(`start-retry:${failedStarts}`);
              log({ event: 'sandbox-retry', tag, id, attempt: failedStarts, error: st.raw });
              await dismissOverlays(popup);
              await dismissStateModal(popup);
              const hit = await clickOwn(popup, '#startawslab')
                || await invoke(popup, 'startawslab', '#startawslab', [1])
                || await clickByText(popup, /start\s*lab/i);
              if (hit) { await sleep(2000); await confirmDialog(popup, 8000); notes.push('retry-start'); }
            }
            lastState = '';
            await sleep(5000);
            continue;
          }
          checkProvisioning(provisioning, st);
          if (st.state === 'session-lost') {
            await closePage(popup);
            popup = await openPopup(canvas);
            listenSubmit(popup);
            scope = scopeOf(popup.url());
            notes.push('relaunch');
            lastState = '';
            await sleep(3000);
            continue;
          }
          // The start click can be swallowed by the Start Lab progress modal, and a
          // session that ended has to be started again. A lab that is already
          // provisioning must be left alone: another Start Lab click cancels the
          // creation that is in flight and the lab never comes up.
          if ((st.state === 'not-started' || st.state === 'ended')
            && !sawCreating
            && Date.now() - begin > 30000 && Date.now() - lastKick > 60000) {
            lastKick = Date.now();
            await dismissOverlays(popup);
            await dismissStateModal(popup);
            const hit = await clickOwn(popup, '#startawslab')
              || await invoke(popup, 'startawslab', '#startawslab', [1])
              || await clickByText(popup, /start\s*lab/i);
            if (hit) { await sleep(2000); await confirmDialog(popup, 8000); notes.push('retry-start'); }
          }
          if (st.state === 'starting') sawCreating = true;
          await sleep(5000);
        }
        if (!ready) throw Error(`not ready after ${Math.round((Date.now() - begin) / 1000)}s`);
        break;
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        const retryable = /sandbox provisioning failed|not ready after|popup never reached the workbench/i.test(msg);
        if (startTry >= startAttempts || !retryable) throw e;
        notes.push(`start-retry:${startTry}`);
        log({ event: 'sandbox-retry', tag, id, attempt: startTry, error: msg.slice(0, 160) });
        try {
          // A fresh workbench page: the sandbox that failed to provision may
          // still be listed on the old one, and a new page gets a new session.
          await closePage(popup);
          await sleep(20000);
          // The Canvas iframe that carries the "Load in a new window" button is
          // spent once it has been used, so reload the assignment page before
          // relaunching - otherwise the launch click times out.
          await canvas.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          popup = await openPopup(canvas);
          listenSubmit(popup);
          scope = scopeOf(popup.url());
          st = await labState(popup, scope);
        } catch (e2) {
          // A failed relaunch must not end the lab: the next attempt opens the
          // workbench again.
          log({ event: 'sandbox-relaunch-failed', tag, id, attempt: startTry, error: String(e2).slice(0, 160) });
        }
      }
    }
    if (!ready) throw Error(`sandbox never became ready after ${startAttempts} attempts`);
    if (docLab) await sleep(3000);

    // --- submit (retry while Vocareum says the lab is still loading) ---
    let sub = null;
    for (let attempt = 1; attempt <= 8; attempt++) {
      await dismissStateModal(popup);
      await dismissOverlays(popup);
      V.submitOk = null;
      V.submitMsg = '';
      V.submitAt = 0;
      V.signal = signal();
      // Click the submit button itself first. Calling confirmSubmitAsnBtn()
      // directly did not trigger a submission on newer workbench shells.
      let clicked = await clickOwn(popup, '#btn-submitasn')
        || !!(await invoke(popup, 'confirmSubmitAsnBtn', '#btn-submitasn', []))
        || !!(await clickByText(popup, /^submit(?: lab)?$/i));
      if (!clicked) {
        // The button can still be disabled while the workbench finishes
        // initializing; wait for a real click instead of burning an attempt.
        notes.push(`submit#${attempt}:disabled`);
        await sleep(3000);
        continue;
      }
      notes.push(`submit#${attempt}:${clicked}`);
      await confirmDialog(popup, 15000, () => V.submitAt > 0);

      // Wait for the endpoint response (event-driven via V.signal) or Canvas,
      // whichever acknowledges first, while polling Canvas every 3s.
      const waitUntil = Date.now() + 25000;
      while (Date.now() < waitUntil && V.submitAt === 0) {
        sub = await submission(context, id).catch(() => null);
        if (confirmed(sub)) break;
        await Promise.race([sleep(3000), V.signal.promise]);
      }
      if (!confirmed(sub) && V.submitAt > 0) {
        sub = await submission(context, id).catch(() => null);
      }
      if (confirmed(sub)) break;
      if (V.submitOk) break;
      if (/still loading|not started/i.test(V.submitMsg || '')) {
        notes.push(`retry:${V.submitMsg.slice(0, 40)}`);
        if (!docLab) {
          // Cloud credentials can appear before the sandbox is provisioned.
          // Never burn the remaining submit attempts while Vocareum still
          // explicitly reports Loading.
          const dl = Date.now() + readyTimeout;
          const waitTracker = provisioningTracker();
          let last = '';
          while (Date.now() < dl) {
            st = await labState(popup, scope);
            if (st.state !== last) {
              log({ event: 'submit-wait', tag, name, state: st.state });
              last = st.state;
            }
            checkProvisioning(waitTracker, st);
            if (isReadyToSubmit(st)) break;
            if (st.state === 'session-lost') {
              await closePage(popup);
              popup = await openPopup(canvas);
              listenSubmit(popup);
              scope = scopeOf(popup.url());
              notes.push('relaunch-submit-wait');
              last = '';
            }
            await sleep(5000);
          }
          if (!isReadyToSubmit(st)) throw Error('lab stayed loading after start');
        } else await sleep(20000);
        continue;
      }
      // The lab has a sandbox but was never started (or the sandbox ended).
      // Start it, wait for the SESSION to be live, and submit again.
      if (/must be started/i.test(V.submitMsg || '')) {
        notes.push(`start-required:${V.submitMsg.slice(0, 30)}`);
        docLab = false;
        const hit = await clickOwn(popup, '#startawslab')
          || await invoke(popup, 'startawslab', '#startawslab', [1])
          || await clickByText(popup, /start\s*lab/i);
        notes.push(`restart:${hit || 'none'}`);
        if (hit) { await sleep(2500); await confirmDialog(popup, 8000); await dismissOverlays(popup); }
        // "Lab status: ready" only means the environment is ready; the lab is
        // submittable once the Cloud Access box shows the AWS CLI, i.e. the
        // session is running. Wait for that, but do not wait forever.
        const dl = Date.now() + readyTimeout;
        const restartTracker = provisioningTracker();
        while (Date.now() < dl) {
          st = await labState(popup, scope);
          checkProvisioning(restartTracker, st);
          if (isReadyToSubmit(st)) { notes.push('session-ready-live'); break; }
          await sleep(5000);
        }
        if (!isReadyToSubmit(st)) throw Error('lab stayed loading after start');
        continue;
      }
      // Unknown answer: let Canvas be the judge before retrying.
      for (let i = 0; i < 12; i++) {
        sub = await submission(context, id).catch(() => null);
        if (confirmed(sub)) break;
        await sleep(5000);
      }
      if (confirmed(sub)) break;
      notes.push(`retry:${(V.submitMsg || 'no answer').slice(0, 40)}`);
      await sleep(8000);
    }

    // --- confirm in Canvas (short: Vocareum already answered success) ---
    // Vocareum's success response proves the submit action landed there.
    // Canvas passback can be reconciled in bulk after workers finish, so do
    // not occupy a worker for a full minute just for delayed grade sync.
    const confirmDeadline = Date.now() + (V.submitOk === true ? Math.min(canvasWaitMs, 12000) : canvasWaitMs);
    while (Date.now() < confirmDeadline) {
      sub = await submission(context, id).catch(() => null);
      if (confirmed(sub)) break;
      await sleep(4000);
    }
    const vocabOk = V.submitOk === true;

    // --- exit the lab ---
    if (!docLab) {
      await invoke(popup, 'endawslab', '#endawslab', [1])
        || await clickOwn(popup, '#endawslab')
        || await clickOwn(popup, '#endclabsbtn')
        || await clickByText(popup, /end\s*lab/i);
      await sleep(2500);
      await confirmDialog(popup, 8000);
      await sleep(1500);
      await clickByText(popup, /^\s*yes\s*$/i);
    }
    await dismissOverlays(popup);
    await dismissStateModal(popup);

    const final = sub;

    return {
      name, id,
      status: confirmed(sub) ? 'submitted' : (vocabOk ? 'vocab-ok' : 'unverified'),
      score: final ? final.score : null,
      notes,
      elapsed_s: Math.round((Date.now() - t0) / 1000),
    };
  } catch (e) {
    return {
      name, id, status: 'error', error: String(e).slice(0, 300), notes,
      elapsed_s: Math.round((Date.now() - t0) / 1000),
    };
  } finally {
    await closePage(popup);
    await closePage(canvas);
  }
}

log({ event: 'startup', tag, stage: 'browser-launch' });
const browser = await launch();
log({ event: 'startup', tag, stage: 'browser-connected' });

/** Canvas student sessions expire; log back in and continue. */
async function relogin(context) {
  const { CCET_EMAIL: email, CCET_PASSWORD: password } = env;
  if (!email || !password) return false;
  const p = await context.newPage();
  try {
    await p.goto('https://awsrestart.instructure.com/login/canvas', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p.getByRole('textbox', { name: 'Email' }).fill(email);
    await p.getByRole('textbox', { name: 'Password' }).fill(password);
    await p.getByRole('button', { name: 'Log In' }).click({ noWaitAfter: true });
    await p.waitForURL((u) => !u.pathname.includes('/login/'), { timeout: 60000 });
    log({ event: 'relogin', tag });
    return true;
  } catch (e) {
    log({ event: 'relogin-failed', tag, error: String(e).slice(0, 160) });
    return false;
  } finally {
    await closePage(p);
  }
}

try {
  const context = await browser.newContext({ storageState: statePath });
  const verifier = await context.newPage();
  log({ event: 'startup', tag, stage: 'canvas-navigate' });
  await verifier.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  log({ event: 'startup', tag, stage: 'canvas-loaded' });

  let all;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      all = await allAssignments(context);
      break;
    } catch (e) {
      if (!String(e).includes('SESSION_EXPIRED')) throw e;
      if (!await relogin(context)) throw e;
      await verifier.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
        { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
  }
  if (!all) throw Error('could not read the assignment list');
  let pending = all.filter((a) => /vocareum\.com/.test(a.tool || ''));
  if (kind === 'lab') pending = pending.filter((a) => /-Lab\b/.test(a.name || ''));
  else if (kind === 'activity') pending = pending.filter((a) => /-Activity\b/.test(a.name || ''));
  else if (kind === 'both') pending = pending.filter((a) => /-(?:Lab|Activity)\b/.test(a.name || ''));
  else throw Error(`Unknown LAB_KIND: ${kind}`);
  if (ignoreSageMaker) pending = pending.filter((a) => !isSageMakerTrainingLab(a.name));
  if (assignmentId) pending = pending.filter((a) => a.id === assignmentId);
  // An item may finish between matrix discovery and job startup. Keep an
  // explicitly assigned item so runOne can report already-scored cleanly.
  if (!assignmentId) pending = pending.filter((a) => needsLabWork(a.submission));
  // A second runner for the same account works from the same pending list, so
  // it must be told which ids the first runner took: the first writes its plan
  // (LAB_PLAN_OUT) and the second excludes it (LAB_EXCLUDE_PLAN).
  if (env.LAB_PLAN_OUT) {
    try { fs.writeFileSync(env.LAB_PLAN_OUT, JSON.stringify(pending.map((a) => a.id))); }
    catch (e) { log({ event: 'plan-write-failed', error: String(e).slice(0, 120) }); }
  }
  if (env.LAB_EXCLUDE_PLAN && fs.existsSync(env.LAB_EXCLUDE_PLAN)) {
    try {
      const taken = new Set(JSON.parse(fs.readFileSync(env.LAB_EXCLUDE_PLAN, 'utf8')));
      pending = pending.filter((a) => !taken.has(a.id));
    } catch (e) { log({ event: 'plan-read-failed', error: String(e).slice(0, 120) }); }
  }
  // LAB_PLAN_IN restricts this runner to an explicit id list, so two runners on
  // the same account never submit the same lab.
  if (env.LAB_PLAN_IN && fs.existsSync(env.LAB_PLAN_IN)) {
    try {
      const want = new Set(JSON.parse(fs.readFileSync(env.LAB_PLAN_IN, 'utf8')));
      pending = pending.filter((a) => want.has(a.id));
    } catch (e) { log({ event: 'plan-read-failed', error: String(e).slice(0, 120) }); }
  }
  // LAB_OFFSET/LAB_LIMIT let a second runner for the same account take a
  // disjoint slice, so two runners never submit the same lab.
  if (offset) pending = pending.slice(offset);
  if (limit) pending = pending.slice(0, limit);

  if (assignmentId && pending.length !== 1) throw Error(`Assignment ${assignmentId} not found in ${kind} queue`);

  log({ event: 'queue', tag, courseId, pending: pending.length, concurrency, offset });

  let index = 0;
  const results = [];
  async function worker(w) {
    // All workers share ONE browser context, so they share the account's
    // single Vocareum session. Vocareum invalidates older sessions when the
    // same user logs in again: isolated per-worker contexts made every new
    // LTI launch kill the sessions already running. A shared cookie jar lets
    // every popup keep using the newest session, matching the 20-worker runs
    // that submitted 68/69 labs.
    await sleep(w * 250);
    while (true) {
      const i = index++;
      if (i >= pending.length) break;
      let r;
      try {
        r = await runOne(context, verifier, pending[i]);
      } catch (e) {
        // One bad lab must not stop the batch.
        r = { name: pending[i].name, id: pending[i].id, status: 'error', error: String(e).slice(0, 300) };
      }
      results.push(r);
      log(r);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, (_, w) => worker(w)));

  // Reconciliation: Canvas is the truth. Re-read every lab we touched and
  // report the ones whose submission never landed, so they can be redone.
  await sleep(20000);
  const touched = new Set(results.map((r) => r.id));
  let after;
  try { after = await allAssignments(context); }
  catch (e) {
    if (!String(e).includes('SESSION_EXPIRED') || !await relogin(context)) throw e;
    await verifier.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    after = await allAssignments(context);
  }
  const missing = unscoredTouched(after, touched);
  const landed = after.filter((a) => touched.has(a.id) && isScored(a.submission)).length;
  log({ event: 'reconcile', tag, landed, missing: missing.length, missingIds: missing.slice(0, 40) });

  log({
    event: 'summary', tag,
    submitted: results.filter((x) => x.status === 'submitted').length,
    vocabOk: results.filter((x) => x.status === 'vocab-ok').length,
    alreadyScored: results.filter((x) => x.status === 'already-scored').length,
    unverified: results.filter((x) => x.status === 'unverified').length,
    error: results.filter((x) => x.status === 'error').length,
    total: results.length,
  });
  // A worker may report an error after Vocareum has already passed its grade
  // back. Only the final Canvas score determines whether the repair job runs.
  if (env.LAB_FAIL_ON_MISSING === '1' && missing.length) {
    process.exitCode = 1;
  }
} finally {
  await closeBrowser(browser);
}
