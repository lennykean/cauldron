// Ticks ten times a second. Every tick goes to a file in the extension's private file system (OPFS) at once,
// so the last line shows when the worker really stopped. Once a second it also measures how fast it runs.
import { port } from './config.js'; // where the test program listens

const TICK = 100;
let n = 0;
let busyWork = 0;

const root = await navigator.storage.getDirectory();
const file = await (await root.getFileHandle('ticks.txt', { create: true })).createSyncAccessHandle();
let at = file.getSize();
const enc = new TextEncoder();
function line(o) { const b = enc.encode(JSON.stringify(o) + '\n'); at += file.write(b, { at }); file.flush(); }

// Work done in 5 ms, to see whether Chrome or Windows slows the worker down in the background.
function speed() {
  const end = performance.now() + 5;
  let i = 0;
  while (performance.now() < end) { for (let k = 0; k < 1000; k++) busyWork = (busyWork * 31 + k) | 0; i++; }
  return i;
}

const session = Date.now();
line({ start: session, isolated: crossOriginIsolated });

setInterval(() => {
  const t = Date.now();
  n++;
  const rec = { t };
  if (n % 10 === 0) rec.speed = speed();
  line(rec);
  if (n % 10 === 0) {
    fetch(`http://127.0.0.1:${port}/tick`, { method: 'POST', body: JSON.stringify({ t, n, speed: rec.speed }) }).catch(() => {});
  }
  // Every 40 s through the service worker. Chrome stops an idle service worker after 30 s, so this also
  // shows that it can start again while no window is open, and that the worker does not depend on it.
  if (n % 400 === 0) postMessage({ type: 'tick', t, n });
}, TICK);

onmessage = ({ data }) => {
  if (data.type === 'page-tick') line({ page: data.t });
  if (data.type === 'collect') {
    const buf = new Uint8Array(file.getSize());
    file.read(buf, { at: 0 });
    new BroadcastChannel('collected').postMessage({ id: data.id, text: new TextDecoder().decode(buf) });
  }
};
