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
import { isSubmitted, isScored, isReadyToSubmit, needsLabWork, unscoredTouched } from './lab-status.mjs';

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

if (!statePath || !fs.existsSync(statePath) || !Number.isInteger(courseId) || courseId <= 0) {
  console.error('Set CCET_STATE and CCET_COURSE_ID.');
  process.exit(2);
}

const log = (o) => console.log(JSON.stringify(o));

// A stray rejection must never take a whole batch down.
process.on('unhandledRejection', (e) => {
  console.log(JSON.stringify({ event: 'unhandled-rejection', error: String(e).slice(0, 200) }));
});

async function allAssignments(page) {
  const read = page.evaluate(async (cid) => {
    let url = `/api/v1/courses/${cid}/assignments?per_page=100&include[]=submission`;
    const all = [];
    while (url) {
      const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(25000) });
      // 401 means the Canvas session expired; the caller re-logs in.
      if (r.status === 401) throw Error('SESSION_EXPIRED');
      if (!r.ok) throw Error(`Canvas assignments HTTP ${r.status}`);
      all.push(...(await r.json()));
      url = (r.headers.get('Link') || '').match(/<([^>]+)>; rel="next"/)?.[1];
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
  }, courseId);
  let timer;
  try {
    return await Promise.race([
      read,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Canvas assignment list timed out')), 45000); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function submission(page, id) {
  return await page.evaluate(async ({ courseId, id }) => {
    const r = await fetch(`/api/v1/courses/${courseId}/assignments/${id}?include[]=submission`,
      { credentials: 'include' });
    if (r.status === 401) throw Error('SESSION_EXPIRED');
    if (!r.ok) throw Error(`Canvas submission HTTP ${r.status}`);
    const s = (await r.json()).submission || {};
    return { workflow_state: s.workflow_state, submitted_at: s.submitted_at, score: s.score };
  }, { courseId, id });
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
    const r = await f.evaluate(async (sid) => {
      const get = async (a) => {
        try {
          const res = await fetch(`/util/vcput.php?a=${a}&stepid=${sid}&version=0&mode=s&type=1`,
            { credentials: 'include' });
          return (await res.text()).replace(/\s+/g, ' ').slice(0, 320);
        } catch (e) { return 'ERR ' + String(e).slice(0, 100); }
      };
      return { labready: await get('labready'), getaws: await get('getaws') };
    }, stepid).catch(() => null);
    if (!r || r.labready === undefined) continue;
    const lr = r.labready || '';
    const ga = r.getaws || '';
    // "AWS CLI:" in the Cloud Access box means the lab session is actually
    // RUNNING. "Lab status: ready" only means the environment is ready, and a
    // lab whose session was never started answers "The lab must be started to
    // Submit." when it is submitted.
    const live = /AWS CLI:/i.test(ga);
    if (/signup\.php|form=login|signin/i.test(ga + lr)) return { state: 'session-lost', raw: (ga || lr).slice(0, 120), live };
    if (/Lab status:\s*ready/i.test(lr)) {
      if (live) return { state: 'ready', raw: ga.slice(0, 120), live: true };
      if (/ended/i.test(ga)) return { state: 'ended', raw: ga.slice(0, 120), live: false };
      return { state: 'ready', raw: lr.slice(0, 120), live: false };
    }
    if (/in creation|starting|provisioning|pending|shutting down|terminated/i.test(lr)) {
      return { state: 'starting', raw: lr.slice(0, 120), live };
    }
    if (/not started/i.test(lr + ga)) return { state: 'not-started', raw: (lr || ga).slice(0, 120), live };
    if (/ended/i.test(lr + ga)) return { state: 'ended', raw: (lr || ga).slice(0, 120), live };
    return { state: 'unknown', raw: (lr || ga).slice(0, 120), live };
  }
  return { state: 'unknown', raw: '' };
}

let lastClickError = '';

/** Click a control by id (optionally filtered by text) inside this lab. */
async function clickOwn(popup, selector, textRe) {
  for (const f of ownFrames(popup)) {
    try {
      const loc = f.locator(selector);
      const n = await loc.count();
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (textRe) {
          const t = await el.innerText().catch(() => '');
          if (!textRe.test(t || '')) continue;
        }
        if (await el.isVisible().catch(() => false)) {
          try {
            // Do not wait for a navigation that the Vocareum workbench may
            // never finish. The caller separately checks the submit response.
            await el.click({ timeout: 5000, noWaitAfter: true });
            return true;
          } catch (e) {
            lastClickError = String(e).split('\n')[0].slice(0, 160);
            try { await el.click({ timeout: 3000, force: true }); return true; }
            catch {
              const clicked = await el.evaluate((node) => { node.click(); return true; }).catch(() => false);
              if (clicked) return true;
            }
          }
        }
      }
    } catch { /* next frame */ }
  }
  return false;
}

/** Text-driven click. The label is the element's own text only. */
async function clickByText(popup, re) {
  for (const f of ownFrames(popup)) {
    const hit = await f.evaluate((rx) => {
      const r = new RegExp(rx.source, rx.flags);
      const els = [...document.querySelectorAll('a, button, input[type=button], input[type=submit], div[id]')];
      const e = els.find((x) => {
        const t = ((x.textContent || '') + ' ' + (x.value || '')).replace(/\s+/g, ' ').trim();
        return t.length > 0 && t.length < 60 && r.test(t);
      });
      if (!e) return null;
      const tag = `${e.tagName}#${e.id || ''}`;
      e.click();
      return tag;
    }, re).catch(() => null);
    if (hit) return hit;
  }
  return null;
}

/** Call a page function if it exists, else click its element. */
async function invoke(popup, fnName, selector, args = []) {
  for (const f of ownFrames(popup)) {
    const r = await f.evaluate(({ fnName, args }) => {
      if (typeof window[fnName] === 'function') {
        try { window[fnName](...args); return `fn:${fnName}`; } catch (e) { return 'err:' + String(e).slice(0, 80); }
      }
      const el = document.querySelector(selector);
      if (!el) return null;
      el.click();
      return `el:${selector}`;
    }, { fnName, args }).catch(() => null);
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
      try {
        const yes = f.locator(
          '.bootbox a[data-handler="0"], .bootbox .modal-footer a[data-handler="0"], .bootbox a.vocbtn-action'
        ).first();
        if (await yes.count() && await yes.isVisible().catch(() => false)) {
          await yes.click({ timeout: 20000 });
          return 'bootbox-yes';
        }
        const any = f.locator('a[data-handler="0"], a.vocbtn-action').first();
        if (await any.count() && await any.isVisible().catch(() => false)) {
          const t = await any.innerText().catch(() => '');
          if (/^\s*(yes|ok|submit|confirm)\s*$/i.test(t || '')) {
            await any.click({ timeout: 20000 });
            return `text:${t.trim()}`;
          }
        }
      } catch { /* next frame */ }
    }
    await sleep(1000);
  }
  return null;
}

/** Close the Start Lab progress modal and friends; they sit over the buttons. */
async function dismissOverlays(popup) {
  for (const f of ownFrames(popup)) {
    try {
      const closed = await f.evaluate(() => {
        const modals = [...document.querySelectorAll('.modal')].filter(
          (m) => m.offsetParent !== null && !m.classList.contains('bootbox'));
        let n = 0;
        for (const m of modals) {
          const c = m.querySelector('.close, .btn-close, [data-dismiss="modal"]');
          if (c) { c.click(); n++; }
        }
        return n;
      });
      if (closed) return closed;
    } catch { /* next frame */ }
  }
  return 0;
}

async function dismissStateModal(popup) {
  for (const f of ownFrames(popup)) {
    try {
      const ok = f.locator('#clabsStateModal_ok').first();
      if (await ok.count() && await ok.isVisible().catch(() => false)) {
        await ok.click({ timeout: 10000 }).catch(() => {});
        return true;
      }
    } catch { /* next frame */ }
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
          await popup.close().catch(() => {});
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
    await popup.close().catch(() => {});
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
  const V = { submitOk: null, submitMsg: '', submitAt: 0 };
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

    const before = await submission(canvas, id).catch(async (e) => {
      if (String(e).includes('SESSION_EXPIRED')) {
        await relogin(context);
        await canvas.goto(`https://awsrestart.instructure.com/courses/${courseId}/assignments/${id}`,
          { waitUntil: 'domcontentloaded', timeout: 60000 });
        return submission(canvas, id);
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
        let start = false;
        let submit = false;
        for (const f of ownFrames(popup)) {
          start ||= !!(await f.locator('#startawslab, #launchclabsbtn').count().catch(() => 0));
          submit ||= !!(await f.locator('#btn-submitasn').count().catch(() => 0));
        }
        if (start || submit) return { start, submit };
        await sleep(2000);
      }
      return { start: false, submit: false };
    };
    let controls = await waitControls();
    for (let retry = 0; retry < 2 && !controls.start && !controls.submit; retry++) {
      const frames = await Promise.all(ownFrames(popup).map(async f => ({
        url: f.url().split('?')[0],
        controls: await f.evaluate(() => [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a')]
          .filter(x => x.getClientRects().length)
          .map(x => ({ id: x.id || '', label: (x.innerText || x.value || '').trim().slice(0, 50) }))
          .filter(x => x.id || /start|submit|lab|assignment/i.test(x.label))
          .slice(0, 15)).catch(() => []),
      })));
      log({ event: 'workbench-controls-missing', tag, id, retry: retry + 1, frames });
      await popup.close().catch(() => {});
      popup = await openPopup(canvas);
      listenSubmit(popup);
      scope = scopeOf(popup.url());
      controls = await waitControls();
    }
    if (!controls.start && !controls.submit) throw Error('workbench controls unavailable after relaunch');
    let docLab = !controls.start;
    if (docLab) notes.push('doc-lab');

    // --- start ---
    let st = await labState(popup, scope);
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
    let ready = docLab;
    let lastState = '';
    let lastKick = 0;
    while (!docLab && Date.now() - begin < readyTimeout) {
      st = await labState(popup, scope);
      if (st.state !== lastState) {
        log({ event: 'status', tag, name, state: st.state, raw: st.raw });
        lastState = st.state;
      }
      if (st.state === 'ready') { ready = true; break; }
      if (st.state === 'session-lost') {
        await popup.close().catch(() => {});
        popup = await openPopup(canvas);
        listenSubmit(popup);
        scope = scopeOf(popup.url());
        notes.push('relaunch');
        lastState = '';
        await sleep(3000);
        continue;
      }
      // The start click can be swallowed by the Start Lab progress modal, and a
      // session that ended has to be started again.
      if ((st.state === 'not-started' || st.state === 'ended')
        && Date.now() - begin > 30000 && Date.now() - lastKick > 60000) {
        lastKick = Date.now();
        await dismissOverlays(popup);
        await dismissStateModal(popup);
        const hit = await clickOwn(popup, '#startawslab')
          || await invoke(popup, 'startawslab', '#startawslab', [1])
          || await clickByText(popup, /start\s*lab/i);
        if (hit) { await sleep(2000); await confirmDialog(popup, 8000); notes.push('retry-start'); }
      }
      await sleep(5000);
    }
    if (!ready) throw Error(`not ready after ${Math.round((Date.now() - begin) / 1000)}s`);
    if (docLab) await sleep(3000);

    // --- submit (retry while Vocareum says the lab is still loading) ---
    let sub = null;
    for (let attempt = 1; attempt <= 8; attempt++) {
      await dismissStateModal(popup);
      await dismissOverlays(popup);
      lastClickError = '';
      V.submitOk = null;
      V.submitMsg = '';
      V.submitAt = 0;
      // Click the submit button itself first. Calling confirmSubmitAsnBtn()
      // directly did not trigger a submission on newer workbench shells.
      let clicked = await clickOwn(popup, '#btn-submitasn')
        || !!(await invoke(popup, 'confirmSubmitAsnBtn', '#btn-submitasn', []))
        || !!(await clickByText(popup, /^submit(?: lab)?$/i));
      if (!clicked) throw Error('submit control not found');
      notes.push(`submit#${attempt}:${clicked}${lastClickError ? ' fallback:' + lastClickError : ''}`);
      await confirmDialog(popup, 15000, () => V.submitAt > 0);

      // Wait for the endpoint or Canvas, whichever acknowledges first.
      for (let w = 0; w < 25 && V.submitAt === 0; w++) {
        if (w % 5 === 0) {
          sub = await submission(verifier, id).catch(() => null);
          if (confirmed(sub)) break;
        }
        await sleep(1000);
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
          let last = '';
          while (Date.now() < dl) {
            st = await labState(popup, scope);
            if (st.state !== last) {
              log({ event: 'submit-wait', tag, name, state: st.state });
              last = st.state;
            }
            if (isReadyToSubmit(st)) break;
            if (st.state === 'session-lost') {
              await popup.close().catch(() => {});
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
        const startedAt = Date.now();
        while (Date.now() < dl) {
          st = await labState(popup, scope);
          if (isReadyToSubmit(st)) { notes.push('session-ready-live'); break; }
          // Some labs have no Cloud Access box at all; after a few minutes an
          // environment that is merely "ready" is the best signal available.
          if (st.state === 'ready' && Date.now() - startedAt > 180000) { notes.push('session-ready-only'); break; }
          await sleep(5000);
        }
        if (st.state !== 'ready') throw Error('lab stayed loading after start');
        continue;
      }
      // Unknown answer: let Canvas be the judge before retrying.
      for (let i = 0; i < 12; i++) {
        sub = await submission(verifier, id).catch(() => null);
        if (confirmed(sub)) break;
        await sleep(5000);
      }
      if (confirmed(sub)) break;
      notes.push(`retry:${(V.submitMsg || 'no answer').slice(0, 40)}`);
      await sleep(8000);
    }

    // --- confirm in Canvas (short: Vocareum already answered success) ---
    const confirmDeadline = Date.now() + canvasWaitMs;
    while (Date.now() < confirmDeadline) {
      sub = await submission(verifier, id).catch(() => null);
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
      await confirmDialog(popup);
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
    if (popup && !popup.isClosed()) await popup.close().catch(() => {});
    if (canvas && !canvas.isClosed()) await canvas.close().catch(() => {});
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
    await p.close().catch(() => {});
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
      all = await allAssignments(verifier);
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
    // Vocareum rotates its session on LTI launch. A single shared browser
    // context makes concurrent popups invalidate each other's cookies, so
    // each worker owns an isolated Vocareum session. Canvas storage state is
    // copied once at creation; re-login, if needed, is local to this worker.
    const workContext = await browser.newContext({ storageState: statePath });
    try {
      await sleep(w * 250);
      while (true) {
        const i = index++;
        if (i >= pending.length) break;
        let r;
        try {
          r = await runOne(workContext, verifier, pending[i]);
        } catch (e) {
          // One bad lab must not stop the batch.
          r = { name: pending[i].name, id: pending[i].id, status: 'error', error: String(e).slice(0, 300) };
        }
        results.push(r);
        log(r);
      }
    } finally {
      await workContext.close().catch(() => {});
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, (_, w) => worker(w)));

  // Reconciliation: Canvas is the truth. Re-read every lab we touched and
  // report the ones whose submission never landed, so they can be redone.
  await sleep(20000);
  const touched = new Set(results.map((r) => r.id));
  let after;
  try { after = await allAssignments(verifier); }
  catch (e) {
    if (!String(e).includes('SESSION_EXPIRED') || !await relogin(context)) throw e;
    await verifier.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    after = await allAssignments(verifier);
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
