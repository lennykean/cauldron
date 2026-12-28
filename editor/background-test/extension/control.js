// The only visible page. It tells the extension where the test program listens, and sends back everything
// that was recorded, including records from before the last restart of Chrome.
import { port } from './config.js'; // where the test program listens

const q = new URLSearchParams(location.search);
const post = (path, o) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: JSON.stringify(o) });

const tell = event => fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', keepalive: true, body: JSON.stringify({ from: 'tab', t: Date.now(), event }) });
tell('page loaded');
for (const type of ['pagehide', 'beforeunload', 'visibilitychange']) addEventListener(type, () => navigator.sendBeacon(`http://127.0.0.1:${port}/event`, JSON.stringify({ from: 'tab', t: Date.now(), event: type })), true);

// Chrome asks "Leave site?" when a page wants that and the user has clicked in it before.
if (q.get('action') === 'guard') {
  const button = document.body.appendChild(document.createElement('button'));
  button.textContent = 'Click me';
  button.onclick = () => tell(`clicked, Chrome counts it as a click: ${navigator.userActivation.hasBeenActive}`);
  addEventListener('beforeunload', e => e.preventDefault());
}

await chrome.runtime.sendMessage({ type: 'start' });
tell('service worker answered');
await post('/ready', { action: q.get('action') });

if (q.get('action') === 'collect') {
  const id = crypto.randomUUID();
  const file = await new Promise((resolve, reject) => {
    const c = new BroadcastChannel('collected');
    c.onmessage = ({ data }) => data.id === id && resolve(data.text);
    const ask = () => new BroadcastChannel('control').postMessage({ type: 'collect', id });
    ask(); const again = setInterval(ask, 1000);
    setTimeout(() => { clearInterval(again); reject(new Error('no answer from the worker')); }, 15000);
  }).catch(e => 'ERROR ' + e);
  const storage = await chrome.runtime.sendMessage({ type: 'dump' });
  await post('/collected', { file, storage, events: JSON.parse(localStorage.getItem('events') ?? '[]') });
}
document.getElementById('s').textContent = 'Done.';
