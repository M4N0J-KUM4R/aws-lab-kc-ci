// One place that knows how to start a browser, on a laptop and on a CI runner.
//
// playwright-core is a dependency of this repo (no browser download needed) and
// the Chrome binary is whatever the machine already has:
//   - macOS:  /Applications/Google Chrome.app/...
//   - ubuntu-latest (GitHub Actions): /usr/bin/google-chrome-stable
// HEADFUL=1 runs Chrome headed under xvfb, which looks far less like a bot to
// Cloudflare than headless Chrome does.
import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);

const CHROME_CANDIDATES = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of CHROME_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch { /* next */ }
  }
  return undefined;
}

/** Launch Chrome and return the browser instance. */
export async function launch() {
  const { chromium } = require('playwright-core');
  const headless = process.env.HEADFUL === '1' ? false : true;
  const executablePath = findChrome();
  if (!executablePath) {
    throw new Error('No Chrome binary found. Set CHROME_PATH.');
  }
  return await chromium.launch({
    headless,
    executablePath,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
}

/** Bound Chrome shutdown so a stuck SSO frame cannot hold a CI job open. */
export async function closeBrowser(browser, timeoutMs = 8000) {
  let timer;
  const timedOut = Symbol('browser-close-timeout');
  try {
    const result = await Promise.race([
      browser.close().then(() => null, () => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(timedOut), timeoutMs); }),
    ]);
    if (result === timedOut) browser.process()?.kill('SIGKILL');
  } finally {
    clearTimeout(timer);
  }
}
