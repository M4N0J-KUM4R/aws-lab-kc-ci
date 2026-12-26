// Log into Canvas as a student and save the browser storage state, so every
// later step (labs, KCs, verification) starts from the same session.
//
// Canvas student sessions expire after a while; the lab runner re-logs in on
// its own (CCET_EMAIL / CCET_PASSWORD), so this script only has to run once.
import fs from 'fs';
import { chromium } from 'playwright-core';
import { launch, closeBrowser } from './browser.mjs';

const { CCET_EMAIL: email, CCET_PASSWORD: password, CCET_STATE: statePath } = process.env;
if (!email || !password || !statePath) {
  console.error('Set CCET_EMAIL, CCET_PASSWORD and CCET_STATE.');
  process.exit(2);
}

const browser = process.env.STATUS_BROWSER === 'chrome'
  ? await chromium.launch({channel: 'chrome', headless: true})
  : await launch();
try {
  const ctx = await browser.newContext();
  const attempts = Math.max(1, Number(process.env.LOGIN_ATTEMPTS || 6));
  let loggedIn = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const page = await ctx.newPage();
    try {
      await page.goto('https://awsrestart.instructure.com/login/canvas',
        { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('textbox', { name: 'Email' }).fill(email);
      await page.getByRole('textbox', { name: 'Password' }).fill(password);
      await page.getByRole('button', { name: 'Log In' }).click({ noWaitAfter: true });
      await page.waitForURL((u) => !u.pathname.includes('/login/'),
        { waitUntil: 'domcontentloaded', timeout: 45000 });
      const profile = await ctx.request.get(
        'https://awsrestart.instructure.com/api/v1/users/self/profile', { timeout: 30000 });
      if (!profile.ok()) throw Error('Canvas profile did not authenticate');
      fs.writeFileSync(statePath, JSON.stringify(await ctx.storageState()), { mode: 0o600 });
      console.log(JSON.stringify({ event: 'logged-in', attempt, title: await page.title(), state: statePath }));
      loggedIn = true;
      break;
    } catch (error) {
      console.error(JSON.stringify({ event: 'login-retry', attempt, error: String(error).split('\n')[0].slice(0, 180) }));
      if (attempt === attempts) throw error;
      await ctx.clearCookies();
      await new Promise(resolve => setTimeout(resolve, 3000 + attempt * 4000 + Math.floor(Math.random() * 6000)));
    } finally {
      await page.close().catch(() => {});
    }
  }
  if (!loggedIn) throw Error('Canvas login did not complete');
} finally {
  await closeBrowser(browser);
}
