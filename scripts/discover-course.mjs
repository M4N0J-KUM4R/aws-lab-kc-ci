// Select the learner's active AWS re/Start Canvas course after login.
import fs from 'node:fs';
import { launch, closeBrowser } from './browser.mjs';

const statePath = process.env.CCET_STATE;
if (!statePath || !fs.existsSync(statePath)) throw Error('Set CCET_STATE to a logged-in Canvas state file');
const browser = await launch();
try {
  const context = await browser.newContext({ storageState: statePath });
  const page = await context.newPage();
  await page.goto('https://awsrestart.instructure.com/courses', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const origin = 'https://awsrestart.instructure.com';
  let url = `${origin}/api/v1/users/self/courses?per_page=100&enrollment_state=active`;
  const all = [];
  while (url) {
    const r = await context.request.get(url, { timeout: 30000 });
    if (!r.ok()) throw Error(`Canvas courses HTTP ${r.status()}`);
    all.push(...await r.json());
    url = ((r.headers()['link'] || '').match(/<([^>]+)>; rel="next"/) || [])[1];
  }
  const courses = all.map(c => ({ id: c.id, name: c.name || '', course_code: c.course_code || '' }));
  const matches = courses.filter(c => /aws\s*re\/?start/i.test(`${c.name} ${c.course_code}`));
  if (matches.length !== 1) throw Error(`Expected one AWS re/Start course; found ${JSON.stringify(courses)}`);
  console.log(`course_id=${matches[0].id}`);
  console.error(JSON.stringify({ event: 'course', id: matches[0].id, name: matches[0].name }));
} finally {
  await closeBrowser(browser);
}
