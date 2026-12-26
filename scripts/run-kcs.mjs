// KC lane: answer every Knowledge Check that is not yet at 100.
//
// The answering logic (and the answer key) lives in kc-batch.template.js,
// which exports one async function: (page) => [{name, questions, score, canvasScore} | {name, error}].
import fs from 'fs';
import { retryFailedLaunch } from './kc-retry.mjs';
import path from 'path';
import { fileURLToPath } from 'url';
import { launch, closeBrowser } from './browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const statePath = env.CCET_STATE;
const courseId = env.CCET_COURSE_ID;
const limit = Number(env.KC_LIMIT || 0);
const passes = Number(env.KC_PASSES || 2);

if (!statePath || !fs.existsSync(statePath) || !Number.isInteger(Number(courseId))) {
  console.error('Set CCET_STATE and CCET_COURSE_ID.');
  process.exit(2);
}

const browser = await launch();
try {
  const ctx = await browser.newContext({ storageState: statePath });
  const page = await ctx.newPage();
  await page.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });

  const source = fs.readFileSync(path.join(here, 'kc-batch.template.js'), 'utf8')
    .replace('__COURSE_ID__', String(courseId))
    .replace('__LIMIT__', String(limit));
  // eslint-disable-next-line no-eval
  const run = eval('(' + source + ')');

  const all = [];
  for (let pass = 1; pass <= passes; pass++) {
    const res = await run(page);
    for (const r of res) console.log(JSON.stringify({ pass, ...r }));
    all.push(...res);
    const done = res.filter((r) => !r.error && r.canvasScore === 100).length;
    console.log(JSON.stringify({ event: 'pass-summary', pass, attempted: res.length, at100: done, errors: res.filter((r) => r.error).length }));
    if (!res.length) break;
    if (res.every((r) => r.error)) {
      if (!retryFailedLaunch(res, pass, passes)) break;
      await new Promise(resolve => setTimeout(resolve, 2000 + Math.random() * 3000));
      continue;
    }
    if (done === res.length && res.length < limit) break;
  }

  // Canvas is the truth: count the KCs that are actually at 100 now.
  const origin = 'https://awsrestart.instructure.com';
  let nextUrl = `${origin}/api/v1/courses/${courseId}/assignments?per_page=100&include[]=submission`;
  const allAssignments = [];
  while (nextUrl) {
    const r = await ctx.request.get(nextUrl, { timeout: 30000 });
    if (!r.ok()) throw Error('Canvas ' + r.status());
    allAssignments.push(...(await r.json()));
    nextUrl = ((r.headers()['link'] || '').match(/<([^>]+)>; rel="next"/) || [])[1];
  }
  const kcs = allAssignments.filter((a) => /^KC\b/.test(a.name || ''));
  const summary = {
    kcTotal: kcs.length,
    kcAt100: kcs.filter((a) => a.submission?.score === 100).length,
    kcPending: kcs.filter((a) => a.submission?.score !== 100)
      .map((a) => `${a.id}:${a.name}`),
  };
  console.log(JSON.stringify({ event: 'kc-final', ...summary }));
  fs.writeFileSync(env.KC_REPORT || 'kc-report.json', JSON.stringify({ ...summary, results: all }, null, 1));
  const targetId = Number(env.KC_ASSIGNMENT_ID || 0);
  const targetIds = (env.KC_ASSIGNMENT_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean);
  const wanted = targetIds.length ? targetIds : (targetId ? [targetId] : []);
  if (wanted.some(id => summary.kcPending.some(item => item.startsWith(`${id}:`)))) {
    process.exitCode = 1;
  }
} finally {
  await closeBrowser(browser);
}
