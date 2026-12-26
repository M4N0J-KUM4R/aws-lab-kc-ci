// One place that knows how to start a browser, on a laptop and on a CI runner.
//
// Blood Browser is a single headless binary (no Chromium download). It speaks
// the Chrome DevTools Protocol, so the scripts keep using playwright-core and
// simply attach with chromium.connectOverCDP().
//
// Install: curl -fsSL https://raw.githubusercontent.com/context-dot-dev/blood-browser/main/install.sh | sh
// Override the binary path with BLOOD_BROWSER_PATH.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** Launch Blood Browser (headless) and return a Playwright browser connected over CDP. */
export async function launch() {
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
    if (result === timedOut) browser.process()?.kill('SIGKILL');
  } finally {
    clearTimeout(timer);
  }
}
