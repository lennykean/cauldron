// Can an open tab hold back Menu > Exit, so that there is time to save the containers?
//   node background-test/guard.mjs      about half a minute, Windows only
// The tab uses the browser's "Leave site?" question. The test clicks in the page, chooses Menu > Exit, waits
// ten seconds without answering, and then answers "Leave".
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromePath, workDir } from '../scripts/paths.mjs';

const run = promisify(execFile);
const sleep = s => new Promise(r => setTimeout(r, s * 1000));
const ticks = [], events = [];
let ready;
const isReady = new Promise(r => ready = r);
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d).on('end', () => {
    res.writeHead(200, { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }).end(req.url === '/action' ? 'guard' : 'ok');
    if (req.url === '/tick') ticks.push(JSON.parse(body).t);
    if (req.url === '/event') events.push(JSON.parse(body));
    if (req.url === '/ready') ready();
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

const tmp = fs.mkdtempSync(path.join(workDir, 'tmp-guard-'));
const extension = path.join(tmp, 'extension');
fs.cpSync(path.join(import.meta.dirname, 'extension'), extension, { recursive: true });
fs.writeFileSync(path.join(extension, 'config.js'), `export const port = ${server.address().port};\n`);
const chrome = spawn(await chromePath(), [`--user-data-dir=${path.join(tmp, 'profile')}`, `--load-extension=${extension}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=520,360', `--window-position=${process.env.WINDOW_POSITION ?? '40,40'}`, 'about:blank'], { stdio: 'ignore' });
const exited = new Promise(r => chrome.on('exit', () => r(Date.now())));
const win = async (action, name) => (await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'windows.ps1'), '-Action', action, '-ProcessId', String(chrome.pid), ...(name ? ['-Name', name] : [])])).stdout.trim();

const result = {};
try {
  await Promise.race([isReady, sleep(30)]);
  await sleep(2);
  result.click = await win('press', 'Click me');
  await sleep(1);
  result.menu = await win('exit-menu');
  const asked = Date.now();
  await Promise.race([exited, sleep(10)]);
  result.stillRunningAfter10s = chrome.exitCode === null;
  result.ticksWhileAsking = ticks.filter(t => t > asked).length;
  if (chrome.exitCode === null) {
    result.answer = await win('press', 'Leave');
    const answered = Date.now();
    const end = await Promise.race([exited, sleep(15)]);
    result.endedAfterAnswer = end ? `${end - answered} ms` : 'did not end';
  }
  result.events = events.filter(e => e.from !== 'offscreen page').map(e => `${e.from}: ${e.event} ${e.t - asked} ms`);
} catch (e) {
  result.error = String(e.stack ?? e);
} finally {
  if (chrome.exitCode === null) spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
  await Promise.race([exited, sleep(5)]);
  server.close(); server.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(JSON.stringify(result, null, 2));
