// Starts the offscreen page and records everything the service worker is told about windows and shutdown.

import { port } from './config.js'; // where the test program listens

function log(event, extra = {}) {
  const t = Date.now();
  // Two records: one through storage, one to the test program over HTTP.
  const key = `sw:${t}:${event}:${Math.random().toString(36).slice(2, 6)}`;
  chrome.storage.local.set({ [key]: { t, event, ...extra } });
  fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', keepalive: true, body: JSON.stringify({ from: 'service worker', t, event, ...extra }) }).catch(() => {});
}

log('service worker started');

async function ensureOffscreen(why) {
  if (await chrome.offscreen.hasDocument()) return;
  try {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Runs containers in workers' });
    await log('offscreen page created', { why });
  } catch (e) {
    if (!/single offscreen/i.test(String(e))) await log('offscreen page failed', { error: String(e) });
  }
}

// Chrome cannot open a page of the extension from the command line while it is still starting, so the
// extension opens it. The test program says what the page should do.
async function begin(why) {
  log(why);
  await ensureOffscreen(why);
  const action = await (await fetch(`http://127.0.0.1:${port}/action`)).text();
  if (action !== 'none') await chrome.tabs.create({ url: `control.html?action=${action}` });
}
chrome.runtime.onInstalled.addListener(d => begin(`runtime.onInstalled (${d.reason})`));
chrome.runtime.onStartup.addListener(() => begin('runtime.onStartup'));
chrome.runtime.onSuspend?.addListener(() => log('runtime.onSuspend'));
chrome.runtime.onSuspendCanceled?.addListener(() => log('runtime.onSuspendCanceled'));
chrome.windows.onCreated.addListener(w => log('windows.onCreated', { id: w.id }));
chrome.windows.onRemoved.addListener(async id => log('windows.onRemoved', { id, left: (await chrome.windows.getAll()).length }));
chrome.tabs.onRemoved.addListener((id, info) => log('tabs.onRemoved', { isWindowClosing: info.isWindowClosing }));

// A port that is open in both directions, to see whether either end hears about the other one going away.
chrome.runtime.onConnect.addListener(p => p.onDisconnect.addListener(() => log('port to offscreen page closed')));

chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.type === 'start') { ensureOffscreen('page').then(() => reply(true)); return true; }
  if (m.type === 'tick') { chrome.storage.local.set({ [`tick:${m.t}`]: m.n }).then(() => reply(true)); return true; }
  if (m.type === 'dump') { chrome.storage.local.get(null).then(reply); return true; }
});
