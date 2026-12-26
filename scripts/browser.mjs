// One place that knows how to start a browser, on a laptop and on a CI runner.
//
// Default: real Chrome, driven by playwright-core. Chrome renders the Rustici
// SCORM player (the Knowledge Checks) and the Vocareum workbench correctly.
//
// Blood Browser is a lightweight headless binary that speaks CDP. It is much
// cheaper per process, but it does NOT render the SCORM player: the KC popup
// stays on "Please wait. Loading..." with no ScormContent frame, and the
// workbench Start Lab click does not take effect. It is therefore opt-in
// (BLOOD_BROWSER=1) and never the default.
//
// Install Blood Browser (optional):
//   curl -fsSL https://raw.githubusercontent.com/context-dot-dev/blood-browser/main/install.sh | sh
// Override the binary path with BLOOD_BROWSER_PATH.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// playwright-core is a dependency of this repo (no browser download needed)
// and the Chrome binary is whatever the machine already has:
//   - macOS:  /Applications/Google Chrome.app/...
//   - ubuntu-latest (GitHub Actions): /usr/bin/google-chrome-stable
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

function findBloodBrowser() {
  if (process.env.BLOOD_BROWSER_PATH) return process.env.BLOOD_BROWSER_PATH;
  const home = process.env.HOME || '';
  const candidates = [
    home && path.join(home, '.local/bin/blood-browser'),
    '/usr/local/bin/blood-browser',
    '/opt/homebrew/bin/blood-browser',
    path.join(process.cwd(), 'blood-browser'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* next */ }
  }
  return 'blood-browser';
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForCdp(endpoint, timeoutMs, child, getStderr) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw Error(`Blood Browser exited with code ${child.exitCode}${getStderr() ? `: ${getStderr()}` : ''}`);
    }
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* listener not up yet */ }
    await sleep(100);
  }
  throw Error(`Blood Browser CDP listener did not start at ${endpoint}${getStderr() ? `: ${getStderr()}` : ''}`);
}

/**
 * Launch a browser and return the Playwright browser instance.
 *
 * Chrome is the default. BLOOD_BROWSER=1 selects the lightweight CDP renderer
 * (it cannot render the SCORM player, so only use it for plain web work).
 */
export async function launch() {
  if (process.env.BLOOD_BROWSER === '1') return await launchBloodBrowser();
  const { chromium } = require('playwright-core');
  const headless = process.env.HEADFUL === '1' ? false : true;
  const executablePath = findChrome();
  if (!executablePath) {
    throw new Error('No Chrome binary found. Set CHROME_PATH (or BLOOD_BROWSER=1).');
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

/** Launch Blood Browser (headless) and return a Playwright browser connected over CDP. */
async function launchBloodBrowser() {
  const { chromium } = require('playwright-core');
  const binary = findBloodBrowser();
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const child = spawn(binary, [
    'serve', '--cdp', '--port', String(port),
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const getStderr = () => stderr.trim().slice(-400);
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  child.on('error', (error) => { stderr = `${stderr}\nspawn: ${error.message}`.slice(-2000); });

  try {
    await waitForCdp(endpoint, 20000, child, getStderr);
  } catch (error) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    throw error;
  }

  let browser;
  try {
    browser = await chromium.connectOverCDP(endpoint);
  } catch (error) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    throw error;
  }

  let closing = false;
  const rawClose = browser.close.bind(browser);
  browser.close = async () => {
    if (closing) return;
    closing = true;
    try {
      await Promise.race([rawClose().catch(() => {}), sleep(4000)]);
    } finally {
      try { child.kill('SIGTERM'); } catch { /* exited */ }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 2000);
      timer.unref?.();
    }
  };
  browser.process = () => child;
  return browser;
}

/** Bound browser shutdown so a stuck page cannot hold a CI job open. */
export async function closeBrowser(browser, timeoutMs = 8000) {
  let timer;
  const timedOut = Symbol('browser-close-timeout');
  try {
    const result = await Promise.race([
      browser.close().then(() => null, () => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), timeoutMs); }),
    ]);
    // Only the Blood Browser launcher owns a child process.
    if (result === timedOut && typeof browser.process === 'function') {
      browser.process()?.kill('SIGKILL');
    }
  } finally {
    clearTimeout(timer);
  }
}
