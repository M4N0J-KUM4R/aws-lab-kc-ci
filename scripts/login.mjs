// Log into Canvas as a student and save the browser storage state, so every
// later step (labs, KCs, verification) starts from the same session.
//
// Canvas student sessions expire after a while; the lab runner re-logs in on
// its own (CCET_EMAIL / CCET_PASSWORD), so this script only has to run once.
import fs from 'fs';
import { launch } from './browser.mjs';

const { CCET_EMAIL: email, CCET_PASSWORD: password, CCET_STATE: statePath } = process.env;
if (!email || !password || !statePath) {
  console.error('Set CCET_EMAIL, CCET_PASSWORD and CCET_STATE.');
  process.exit(2);
}

const browser = await launch();
try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('https://awsrestart.instructure.com/login/canvas', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByRole('textbox', { name: 'Password' }).fill(password);
  await page.getByRole('button', { name: 'Log In' }).click({ noWaitAfter: true });
  await page.waitForURL((u) => !u.pathname.includes('/login/'), { timeout: 60000 });
  fs.writeFileSync(statePath, JSON.stringify(await ctx.storageState()), { mode: 0o600 });
  console.log(JSON.stringify({ event: 'logged-in', title: await page.title(), state: statePath }));
} finally {
  await browser.close();
}
