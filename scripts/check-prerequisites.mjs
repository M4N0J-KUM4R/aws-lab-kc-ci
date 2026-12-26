import fs from 'node:fs';
import { launch, closeBrowser } from './browser.mjs';

const state = process.env.CCET_STATE;
const course = Number(process.env.CCET_COURSE_ID);
if (!state || !fs.existsSync(state) || !course) throw Error('Missing Canvas state or course');
const browser = await launch();
try {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  await page.goto(`https://awsrestart.instructure.com/courses/${course}/modules`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  const r = await context.request.get(
    `https://awsrestart.instructure.com/api/v1/courses/${course}/modules?per_page=100`,
    { timeout: 30000 });
  if (!r.ok()) throw Error(`Modules HTTP ${r.status()}`);
  const modules = await r.json();
  const launchModule = (modules || []).find((m) => /AWS re\/Start Launch/i.test(m.name || ''));
  const locked = launchModule && launchModule.state !== 'completed'
    ? { name: launchModule.name, state: launchModule.state || 'not completed' } : null;
  console.log(JSON.stringify({ event: 'prerequisite-check', course, locked }));
  if (locked) throw Error(`PREREQUISITES_LOCKED: ${locked.name} is ${locked.state}`);
} finally {
  await closeBrowser(browser);
}
