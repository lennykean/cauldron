// Opens a page in a separate headless Chrome and waits for its report.
// The profile is temporary, and only the Chrome started here is stopped.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { root } from './loader.mjs';

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm',
};

function findChrome() {
  const places = [
    process.env.CHROME_PATH,
    ...['LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)'].map(
      (name) => process.env[name] && join(process.env[name], 'Google/Chrome/Application/chrome.exe')),
    '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const found = places.find((path) => path && existsSync(path));
  if (!found) throw new Error('Chrome was not found. Set CHROME_PATH.');
  return found;
}

function serve(onReport) {
  const server = createServer((request, response) => {
    // Shared memory needs these two headers.
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'POST') {
      const parts = [];
      request.on('data', (part) => parts.push(part));
      request.on('end', () => {
        response.end();
        onReport(JSON.parse(Buffer.concat(parts).toString()));
      });
      return;
    }
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname));
    const file = join(root, path);
    const allowed = ['web', 'build', 'node_modules'].some((dir) => file.startsWith(join(root, dir) + sep));
    if (!allowed || !existsSync(file)) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    response.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/**
 * Loads `page` (for example `/web/test.html`). The page sends its messages with
 * `fetch('/report', { method: 'POST', body: JSON.stringify(message) })`.
 * Resolves with the message that has `done: true`.
 */
export async function runInChrome(page, { timeout = 120_000, onMessage = () => {}, flags = [] } = {}) {
  let finish;
  const finished = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  const server = await serve((message) => {
    if (message.error) finish.reject(new Error(`in the browser: ${message.error}`));
    else if (message.done) finish.resolve(message);
    else onMessage(message);
  });
  const profileBase = join(root, 'build');
  mkdirSync(profileBase, { recursive: true });
  const profile = mkdtempSync(join(profileBase, 'chrome-profile-'));
  const chrome = spawn(findChrome(), [
    '--headless=new', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--mute-audio', ...flags,
    `http://127.0.0.1:${server.address().port}${page}`,
  ], { stdio: 'ignore' });
  chrome.once('error', finish.reject);
  chrome.once('exit', (code) => finish.reject(new Error(`Chrome stopped by itself (${code})`)));
  const timer = setTimeout(
    () => finish.reject(new Error(`no result after ${timeout / 1000} seconds`)), timeout);
  try {
    return await finished;
  } finally {
    clearTimeout(timer);
    chrome.removeAllListeners('exit');
    const gone = new Promise((resolve) => chrome.once('exit', resolve));
    if (chrome.exitCode === null && chrome.kill()) await gone;
    server.closeAllConnections();
    server.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}
