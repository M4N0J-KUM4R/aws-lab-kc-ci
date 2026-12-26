// Discover only KCs that are not yet scored 100, then create one Actions job
// per remaining KC. The Canvas assignment IDs differ between course cohorts.
import fs from 'node:fs';
import { launch, closeBrowser } from './browser.mjs';

const statePath = process.env.CCET_STATE;
const courseId = Number(process.env.CCET_COURSE_ID);
if (!statePath || !fs.existsSync(statePath) || !Number.isInteger(courseId) || courseId <= 0) {
  throw Error('Set CCET_STATE and CCET_COURSE_ID');
}

const browser = await launch();
try {
  const context = await browser.newContext({ storageState: statePath });
  const page = await context.newPage();
  await page.goto(`https://awsrestart.instructure.com/courses/${courseId}/modules`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  const origin = 'https://awsrestart.instructure.com';
  let url = `${origin}/api/v1/courses/${courseId}/assignments?per_page=100&include[]=submission`;
  const all = [];
  while (url) {
    const response = await context.request.get(url, { timeout: 30000 });
    if (!response.ok()) throw Error(`Canvas assignments HTTP ${response.status()}`);
    all.push(...await response.json());
    url = ((response.headers()['link'] || '').match(/<([^>]+)>; rel="next"/) || [])[1];
  }
  const kcs = all.filter(a => /^KC\b/.test(a.name || '')).map(a => ({
    id: a.id,
    at100: a.submission?.score === 100,
  }));
  const pending = kcs.filter(kc => !kc.at100).map(kc => ({ assignment_id: kc.id }));
  console.log(`kc_total=${kcs.length}`);
  console.log(`kc_pending=${pending.length}`);

  // One job per KC means one Chrome tree per KC: 91 jobs (and 91 browser
  // trees) for a single account. With KC_BATCH the pending KCs are grouped so
  // one browser answers several KCs, which is what the runner can do.
  const batchSize = Number(process.env.KC_BATCH || 0);
  let matrix;
  if (batchSize > 1) {
    const include = [];
    for (let i = 0; i < pending.length; i += batchSize) {
      const ids = pending.slice(i, i + batchSize).map(p => p.assignment_id);
      include.push({ batch: Math.floor(i / batchSize) + 1, assignment_ids: ids.join(',') });
    }
    matrix = { include: include.length ? include : [{ batch: 0, assignment_ids: '0' }] };
  } else {
    matrix = { include: pending.length ? pending : [{ assignment_id: 0 }] };
  }
  console.log(`kc_matrix=${JSON.stringify(matrix)}`);
} finally {
  await closeBrowser(browser);
}
