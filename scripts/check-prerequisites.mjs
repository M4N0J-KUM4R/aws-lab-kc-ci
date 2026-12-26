import fs from 'node:fs';
import { launch } from './browser.mjs';

const state = process.env.CCET_STATE;
const course = Number(process.env.CCET_COURSE_ID);
if (!state || !fs.existsSync(state) || !course) throw Error('Missing Canvas state or course');
const browser = await launch();
try {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  await page.goto(`https://awsrestart.instructure.com/courses/${course}/modules`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  const locked = await page.evaluate(async (id) => {
    const r = await fetch(`/api/v1/courses/${id}/modules?per_page=100`, { credentials: 'include' });
    if (!r.ok) throw Error(`Modules HTTP ${r.status}`);
    const modules = await r.json();
    const launch = modules.find((m) => /AWS re\/Start Launch/i.test(m.name || ''));
    return launch && launch.state !== 'completed'
      ? { name: launch.name, state: launch.state || 'not completed' } : null;
  }, course);
  console.log(JSON.stringify({ event: 'prerequisite-check', course, locked }));
  if (locked) throw Error(`PREREQUISITES_LOCKED: ${locked.name} is ${locked.state}`);
} finally {
  await browser.close();
}
