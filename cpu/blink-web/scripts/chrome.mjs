// Starts a separate headless Chrome with its own temporary profile, so that it
// never touches the Chrome windows that are already open, and opens one page.
//
// All of it together may use at most LIMIT_MB of memory. On Windows, the system
// enforces that. Elsewhere, run this in a container with a limit.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMIT_MB = 1500;

const PLACES = [
  process.env.CHROME,
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.ProgramFiles ?? '', 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/google-chrome', '/usr/bin/chromium',
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openChrome(url) {
  const chrome = PLACES.find((p) => p && existsSync(p));
  if (!chrome) throw new Error('Chrome not found. Set CHROME to its path.');
  const work = join(dirname(fileURLToPath(import.meta.url)), '..', '.work');
  mkdirSync(work, { recursive: true });
  const profile = mkdtempSync(join(work, 'chrome-profile-'));
  const args = [
    '--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
    '--disable-gpu', '--remote-debugging-port=0', url,
  ];
  const child = process.platform === 'win32'
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dirname(fileURLToPath(import.meta.url)), 'limited.ps1')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, LIMIT_MB: String(LIMIT_MB), LIMITED_PROGRAM: chrome, LIMITED_ARGS: JSON.stringify(args) },
    })
    : spawn(chrome, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.once('exit', resolve));

  return {
    exited,
    // Closes Chrome and returns the most memory it used, in MB.
    async close() {
      const port = join(profile, 'DevToolsActivePort');
      for (let i = 0; i < 50 && !existsSync(port) && child.exitCode === null; i++) await sleep(100);
      if (existsSync(port)) {
        const [number, path] = readFileSync(port, 'utf8').split('\n');
        const ws = new WebSocket(`ws://127.0.0.1:${number}${path}`);
        await new Promise((resolve) => { ws.onopen = resolve; ws.onerror = resolve; });
        if (ws.readyState === 1) ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      }
      // Ending the limiter ends Chrome too.
      const late = setTimeout(() => child.kill(), 8000);
      await exited;
      clearTimeout(late);
      for (let i = 0; i < 40; i++) {
        try { rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(250); }
      }
      return parseInt(output, 10) || undefined;
    },
  };
}
