// Discover unfinished Vocareum labs and activities for one Canvas cohort.
// Each assignment becomes one independent GitHub Actions matrix job.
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
  const assignments = all.map(a => ({
    id: a.id,
    name: a.name,
    tool: a.external_tool_tag_attributes?.url || '',
    score: a.submission?.score,
    at: a.submission?.submitted_at,
    state: a.submission?.workflow_state,
  }));
  const items = assignments.filter(a => /vocareum\.com/.test(a.tool) && /-(?:Lab|Activity)\b/.test(a.name || ''));
  const done = a => (a.score !== null && a.score !== undefined && Number(a.score) > 0)
    || !!a.at || ['submitted', 'graded', 'pending_review'].includes(a.state || '');
  const pending = items.filter(a => !done(a));
  console.log(`lab_activity_total=${items.length}`);
  console.log(`lab_activity_pending=${pending.length}`);
  console.log(`lab_activity_matrix=${JSON.stringify({ include: pending.length
    ? pending.map(a => ({ assignment_id: a.id, kind: /-Activity\b/.test(a.name) ? 'activity' : 'lab' }))
    : [{ assignment_id: 0, kind: 'none' }] })}`);
} finally {
  await closeBrowser(browser);
}
