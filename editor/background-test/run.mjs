// Question B: do workers in an extension keep running after Chrome's last window closes?
//
//   node background-test/run.mjs                   the full test, about three minutes
//   node background-test/run.mjs --no-permission   the same without the "background" permission
//   node background-test/run.mjs --setting-off     with Chrome's own setting for background apps turned off
//   node background-test/run.mjs --closed 600      keep the window closed for ten minutes
//   node background-test/run.mjs --quit session    quit the way Windows does when the user signs out
//
// It opens a small window of Chrome for Testing with its own temporary profile. Windows only.
// `npm run test:background` does the same on a hidden desktop, so that the window does not get in the way.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromePath, workDir } from '../scripts/paths.mjs';

const run = promisify(execFile);
const here = import.meta.dirname;
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const withPermission = !process.argv.includes('--no-permission');
const settingOff = process.argv.includes('--setting-off'); // "Continue running background apps when Google Chrome is closed"
const closedSeconds = Number(arg('--closed', '70'));
const quit = arg('--quit', 'menu');
const openSeconds = 20;
const ID = 'ehgieaadkkmhhfcifpkolnffdabfdeok'; // from "key" in the manifest
const sleep = s => new Promise(r => setTimeout(r, s * 1000));
const clock = t => new Date(t).toISOString().slice(11, 23);

// --- the test program's own record, independent of anything Chrome stores
const pings = [], pagePings = [], events = [], waiting = new Map();
let action = 'start'; // what the extension's page should do when Chrome starts
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d).on('end', () => {
    res.writeHead(200, { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }).end(req.url === '/action' ? action : 'ok');
    const data = body ? JSON.parse(body) : {};
    if (req.url === '/action') return;
    if (req.url === '/tick') pings.push({ ...data, got: Date.now() });
    else if (req.url === '/page-tick') pagePings.push(data);
    else if (req.url === '/event') { events.push({ ...data, got: Date.now() }); }
    else waiting.get(req.url)?.(data);
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const next = (url, seconds) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`nothing on ${url} after ${seconds} s`)), seconds * 1000);
  waiting.set(url, d => { clearTimeout(timer); waiting.delete(url); resolve(d); });
});

// --- Chrome
const tmp = fs.mkdtempSync(path.join(workDir, 'tmp-background-'));
const profile = path.join(tmp, 'profile');
const extension = path.join(tmp, 'extension');
fs.cpSync(path.join(here, 'extension'), extension, { recursive: true });
fs.writeFileSync(path.join(extension, 'config.js'), `export const port = ${port};\n`);
if (!withPermission) {
  const f = path.join(extension, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(f, 'utf8'));
  m.permissions = m.permissions.filter(p => p !== 'background');
  fs.writeFileSync(f, JSON.stringify(m));
}
if (settingOff) {
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'Local State'), JSON.stringify({ background_mode: { enabled: false } }));
}
const collectPage = `chrome-extension://${ID}/control.html?action=collect`;
const flags = [`--user-data-dir=${profile}`, `--load-extension=${extension}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=520,360', `--window-position=${process.env.WINDOW_POSITION ?? '40,40'}`];
const program = await chromePath();
let chrome;
const launched = [];
function launch(url) {
  const p = spawn(program, [...flags, url], { stdio: 'ignore' });
  p.exited = new Promise(r => p.on('exit', code => { p.gone = Date.now(); r(code); }));
  launched.push(p);
  return p;
}
const win = async (action) => (await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'windows.ps1'), '-Action', action, '-ProcessId', String(chrome.pid)])).stdout.trim();
const runKey = async () => (await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'])).stdout;

const autostartBefore = await runKey();
const say = s => console.log(`${clock(Date.now())}  ${s}`);
const result = { permission: withPermission, ...(settingOff ? { chromeSetting: 'off' } : {}), quit };
const heard = since => events.map(e => `${e.from}: ${e.event}${e.left !== undefined ? ` (${e.left} left)` : ''}${e.isWindowClosing ? ' (window closing)' : ''} +${e.t - since} ms`);
try {
  chrome = launch('about:blank');
  await next('/ready', 30);
  say(`Chrome for Testing is open (process ${chrome.pid}), "background" permission: ${withPermission ? 'yes' : 'no'}`);
  await sleep(openSeconds);
  say(`windows: ${(await win('list')).split('\n').length}, ticks so far: ${pings.length}`);

  action = 'collect';

  // Close the last window like a click on the X.
  events.length = 0;
  const closeSent = Date.now();
  await win('close');
  let left = 'x';
  for (let i = 0; i < 20 && left && !chrome.gone; i++) { await sleep(0.25); left = chrome.gone ? '' : await win('list'); }
  const closedAt = Date.now();
  say('last window closed');
  setTimeout(() => { result.heardWhenLastWindowClosed = heard(closeSent); }, 3000);
  await Promise.race([sleep(closedSeconds), chrome.exited]);
  if (chrome.gone) {
    result.keptRunning = false;
    result.secondsUntilExit = +((chrome.gone - closedAt) / 1000).toFixed(1);
    say(`Chrome ended by itself ${result.secondsUntilExit} s after the window closed. Last tick: ${clock(pings.at(-1).t)}`);
    chrome = launch('about:blank');
  } else {
    result.keptRunning = true;
    result.windowsWhileClosed = (await win('list')) || 'none';
    result.trayIcon = (await win('tray')) ? 'yes' : 'no';
    say(`${closedSeconds} s later: process still there, windows: ${result.windowsWhileClosed}, tray icon: ${result.trayIcon}, ticks received while closed: ${pings.filter(p => p.t > closedAt).length}`);
    // Start Chrome again, like a click on its icon. The running process opens the window.
    launch(collectPage);
  }
  const reopenedAt = Date.now();
  const pageWhileClosed = pagePings.filter(p => p.t > closedAt && p.t < reopenedAt);
  result.offscreenPageTimerWhileClosed = `${pageWhileClosed.length} of about ${Math.round((reopenedAt - closedAt) / 1000)}, last one ${pageWhileClosed.length ? ((reopenedAt - pageWhileClosed.at(-1).t) / 1000).toFixed(1) : '-'} s before reopening`;
  result.workerHeardLiveWhileClosed = `${pings.filter(p => p.t > closedAt && p.t < reopenedAt).length} of about ${Math.round((reopenedAt - closedAt) / 1000)}`;
  const data = await next('/collected', 40);
  say('window open again, records collected');

  // --- ticks from the worker's own file
  const lines = data.file.split('\n').filter(Boolean).map(l => JSON.parse(l));
  const starts = lines.filter(l => l.start).map(l => l.start);
  const ticks = lines.filter(l => l.t);
  const during = ticks.filter(x => x.t >= closedAt && x.t <= reopenedAt);
  const gap = list => list.slice(1).reduce((m, x, i) => { const g = x.t - list[i].t; return g > m.ms ? { ms: g, at: clock(list[i].t) } : m; }, { ms: 0 });
  const median = l => l.sort((a, b) => a - b)[l.length >> 1];
  const speed = list => median(list.filter(x => x.speed).map(x => x.speed));
  result.workerStarts = starts.length;
  result.workerCanShareMemory = lines.find(l => l.start).isolated;
  result.ticksWhileClosed = `${during.length} of about ${Math.round((reopenedAt - closedAt) / 100)}`;
  result.longestGapWhileOpen = gap(ticks.filter(x => x.t < closedAt));
  result.longestGapWhileClosed = gap(during);
  result.longestGapOverall = gap(ticks);
  result.speedOpen = speed(ticks.filter(x => x.t < closedAt));
  result.speedClosed = speed(during);
  const inStorage = Object.keys(data.storage).filter(k => k.startsWith('tick:')).map(k => +k.slice(5)).filter(t => t >= closedAt && t <= reopenedAt);
  result.writesToChromeStorageWhileClosed = `${inStorage.length} (one every 40 s)`;
  result.serviceWorkerStartsWhileClosed = Object.entries(data.storage).filter(([k, v]) => k.startsWith('sw:') && v.event === 'service worker started' && v.t >= closedAt && v.t <= reopenedAt).map(([, v]) => clock(v.t));

  // --- quit normally
  await sleep(3);
  events.length = 0;
  const quitAt = Date.now();
  if (quit === 'menu') say(await win('exit-menu'));
  else if (quit === 'session') say(await win('end-session'));
  else throw new Error(`--quit ${quit}?`);
  const code = await Promise.race([chrome.exited, sleep(20).then(() => 'still running after 20 s')]);
  result.quitExit = code;
  result.quitTook = chrome.gone ? `${chrome.gone - quitAt} ms` : 'did not end';
  result.trayAfterQuit = chrome.gone ? undefined : { windows: (await win('list')) || 'none', tray: await win('tray'), ticks: pings.filter(p => p.t > quitAt + 5000).length };
  await sleep(1);
  result.heardLiveDuringQuit = heard(quitAt);
  const lastPing = pings.at(-1)?.t;
  if (!chrome.gone) throw new Error('Chrome is still running');

  // --- start again and look at what survived
  chrome = launch('about:blank');
  const after = await next('/collected', 40);
  const lines2 = after.file.split('\n').filter(Boolean).map(l => JSON.parse(l));
  const lastSession = lines2.findLastIndex(l => l.start);
  const before = lines2.slice(0, lastSession).filter(l => l.t);
  result.lastTickInFile = `+${before.at(-1).t - quitAt} ms after quitting`;
  result.lastTickHeardLive = lastPing ? `+${lastPing - quitAt} ms` : undefined;
  result.savedByServiceWorker = Object.entries(after.storage).filter(([k, v]) => k.startsWith('sw:') && v.t >= quitAt - 50 && v.t < lines2[lastSession].start - 200).map(([, v]) => `${v.event} +${v.t - quitAt} ms`);
  result.savedByOffscreenPage = after.events.filter(e => e.t >= quitAt - 50 && e.t < lines2[lastSession].start - 200).map(e => `${e.event} +${e.t - quitAt} ms`);
  result.allOffscreenEvents = after.events.map(e => `${clock(e.t)} ${e.event}${e.state ? ' ' + e.state : ''}`);
  await win('exit-menu'); await Promise.race([chrome.exited, sleep(10)]);
} catch (e) {
  result.error = String(e.stack ?? e);
  if (chrome && !chrome.gone) result.windowsNow = await win('list').catch(String);
  result.lastEvents = events.slice(-12).map(e => `${clock(e.t)} ${e.from}: ${e.event}`);
} finally {
  for (const p of launched.filter(p => !p.gone)) {
    spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    await Promise.race([p.exited, sleep(5)]);
  }
  server.close(); server.closeAllConnections();
  result.autostartEntryAdded = (await runKey()) !== autostartBefore;
  await sleep(1);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { result.cleanup = String(e); }
}
console.log(JSON.stringify(result, null, 2));

const [got, wanted] = (result.ticksWhileClosed ?? '0 of about 1').split(' of about ').map(Number);
const yes = result.keptRunning && result.workerStarts === 1 && got > wanted * 0.95 && result.longestGapWhileClosed.ms < 1000;
console.log(`\nDoes the worker keep running after the last window closes, ${withPermission ? 'with' : 'without'} the "background" permission${settingOff ? ' and with Chrome\'s setting for it turned off' : ''}? ${yes ? 'Yes' : 'No'}.`);
process.exitCode = result.error || yes !== (withPermission && !settingOff) ? 1 : 0;
