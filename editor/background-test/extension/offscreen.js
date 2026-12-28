// The offscreen page owns the worker. It has no chrome.storage, so it writes to localStorage (which
// is synchronous) and asks the service worker to write to chrome.storage.
import { port } from './config.js'; // where the test program listens

const worker = new Worker('worker.js', { type: 'module', name: 'ticker' });

function note(event, extra = {}) {
  const t = Date.now();
  const all = JSON.parse(localStorage.getItem('events') ?? '[]');
  all.push({ t, event, ...extra });
  localStorage.setItem('events', JSON.stringify(all));
  navigator.sendBeacon(`http://127.0.0.1:${port}/event`, JSON.stringify({ from: 'offscreen page', t, event, ...extra }));
}

for (const type of ['pagehide', 'pageshow', 'beforeunload', 'unload', 'freeze', 'resume']) addEventListener(type, () => note(type));
document.addEventListener('visibilitychange', () => note('visibilitychange', { state: document.visibilityState }));
document.addEventListener('freeze', () => note('document freeze'));

const swPort = chrome.runtime.connect();
swPort.onDisconnect.addListener(() => note('port to service worker closed'));

worker.onmessage = ({ data }) => {
  if (data.type === 'tick') chrome.runtime.sendMessage({ type: 'tick', t: data.t, n: data.n }).catch(() => {});
};
// The page's own timer, to compare with the worker's. The worker writes it to the file.
setInterval(() => {
  const t = Date.now();
  worker.postMessage({ type: 'page-tick', t });
  fetch(`http://127.0.0.1:${port}/page-tick`, { method: 'POST', body: JSON.stringify({ t }) }).catch(() => {});
}, 1000);

const bc = new BroadcastChannel('control');
bc.onmessage = async ({ data }) => {
  if (data.type === 'collect') worker.postMessage({ type: 'collect', id: data.id });
};
note('offscreen page started', { visibility: document.visibilityState, isolated: crossOriginIsolated });
