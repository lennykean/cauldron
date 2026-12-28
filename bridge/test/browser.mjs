// Uses the bridge from a real Chrome, on this PC.
//
//   node test/browser.mjs
//
// It starts its own Chrome without a window and with an empty profile, and closes it at the end.
// The pages build and read raw packets in JavaScript. The browser will really use smoltcp for
// that, but a few packets are enough to show that the link works, and how fast Chrome takes them.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freePort } from './lab.mjs';

const CHROME = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES]
  .map((folder) => join(folder ?? '', 'Google/Chrome/Application/chrome.exe'))
  .find(existsSync);
if (!CHROME) throw new Error('Chrome is not installed');
const BRIDGE = fileURLToPath(new URL('../dist/windows/cauldron-bridge.exe', import.meta.url));
const TESTCLIENT = fileURLToPath(new URL('../dist/windows/testclient.exe', import.meta.url));
const TOKEN = 'token-for-the-browser-test';

/** Runs in the page: opens the link and returns a small client. */
const LIBRARY = `
  function connect(port, token, publish = []) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket('ws://127.0.0.1:' + port + '/');
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', version: 1, token, publish }));
      socket.onclose = (event) => reject(new Error('closed ' + event.code + ' ' + event.reason));
      socket.onmessage = (event) => resolve({ socket, welcome: JSON.parse(event.data) });
    });
  }
  const ip = (text) => text.split('.').map(Number);
  function checksum(bytes, sum = 0) {
    for (let i = 0; i < bytes.length; i += 2) sum += (bytes[i] << 8) | (bytes[i + 1] ?? 0);
    while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
    return ~sum & 0xffff;
  }
  function packet(from, to, protocol, payload) {
    const bytes = new Uint8Array(20 + payload.length);
    const length = bytes.length;
    bytes.set([0x45, 0, length >> 8, length & 255, 0, 0, 0x40, 0, 64, protocol, 0, 0, ...ip(from), ...ip(to)]);
    const sum = checksum(bytes.subarray(0, 20));
    bytes[10] = sum >> 8;
    bytes[11] = sum & 255;
    bytes.set(payload, 20);
    return bytes;
  }
  function ping(from, to, seq) {
    const icmp = new Uint8Array(64);
    icmp.set([8, 0, 0, 0, 0, 1, seq >> 8, seq & 255]);
    const sum = checksum(icmp);
    icmp[2] = sum >> 8;
    icmp[3] = sum & 255;
    return packet(from, to, 1, icmp);
  }
  async function roundTrips(link, to, count) {
    const times = [];
    for (let seq = 0; seq < count; seq++) {
      const start = performance.now();
      const answer = new Promise((resolve) => {
        link.socket.onmessage = (event) => resolve(new Uint8Array(event.data));
        setTimeout(resolve, 2000);
      });
      link.socket.send(ping(link.welcome.address, to, seq));
      const reply = await answer;
      if (!reply) continue; // Lost. That is normal on a real network.
      if (reply[20] !== 0) throw new Error('not a reply: ICMP ' + reply[20] + '/' + reply[21]);
      times.push(performance.now() - start);
    }
    if (times.length === 0) throw new Error('no replies');
    return times.sort((a, b) => a - b)[times.length >> 1];
  }`;

/** Controls Chrome through its debugging protocol, which uses two pipes here. */
class Browser {
  constructor(profile) {
    this.process = spawn(CHROME, [
      '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
    this.waiting = [];
    let text = '';
    this.process.stdio[4].setEncoding('utf8').on('data', (part) => {
      const messages = (text + part).split('\0');
      text = messages.pop();
      for (const message of messages.map((m) => JSON.parse(m))) this.waiting[message.id]?.(message);
    });
  }

  async send(method, params = {}, sessionId) {
    const answer = new Promise((resolve) => this.waiting.push(resolve));
    this.process.stdio[3].write(`${JSON.stringify({ id: this.waiting.length - 1, method, params, sessionId })}\0`);
    const { result, error } = await answer;
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  }

  /** Returns a function that runs a script in a page or a background worker. The function returns
   *  the script's result, or the message of its error. */
  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return async (expression) => {
      const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
        expression: `(async () => { ${LIBRARY}; return (${expression}); })()`,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      return exceptionDetails ? exceptionDetails.exception?.description?.split('\n')[0] : result.value;
    };
  }

  async open(url) {
    const run = await this.attach((await this.send('Target.createTarget', { url })).targetId);
    for (let i = 0; i < 100 && (await run('location.href + document.readyState')) !== `${url}complete`; i++) await sleep(100);
    return run;
  }

  /** Installs an extension that needs no permissions, and returns its ID. */
  async install(folder) {
    mkdirSync(folder);
    const manifest = { manifest_version: 3, name: 'test', version: '1', background: { service_worker: 'worker.js' } };
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest));
    writeFileSync(join(folder, 'worker.js'), '');
    writeFileSync(join(folder, 'page.html'), '<title>test</title>');
    return (await this.send('Extensions.loadUnpacked', { path: folder })).id;
  }

  async worker(extension) {
    const { targetInfos } = await this.send('Target.getTargets');
    return this.attach(targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extension)).targetId);
  }
}

const site = http.createServer((_, response) => response.setHeader('Content-Type', 'text/html').end('<title>test</title>'));
const [allowed, foreign, bridgePort] = [await freePort(), await freePort(), await freePort()];
site.listen(allowed, '127.0.0.1');
const other = http.createServer(site.listeners('request')[0]).listen(foreign, '127.0.0.1');
const work = fileURLToPath(new URL('../.work/', import.meta.url));
mkdirSync(work, { recursive: true });
const folder = mkdtempSync(join(work, 'chrome-'));
const browser = new Browser(join(folder, 'profile'));
const flood = spawn(TESTCLIENT, ['flood'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
flood.stdout.setEncoding('utf8');
let bridge, log = '';

try {
  const { product } = await browser.send('Browser.getVersion');
  console.log(`${product}, without a window\n`);
  const extension = await browser.install(join(folder, 'extension'));
  const origins = [`http://127.0.0.1:${allowed}`, 'https://example.com', `chrome-extension://${extension}`];
  bridge = spawn(BRIDGE, ['--port', String(bridgePort), ...origins.flatMap((origin) => ['--origin', origin])], {
    env: { ...process.env, CAULDRON_BRIDGE_TOKEN: TOKEN },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  bridge.stderr.setEncoding('utf8').on('data', (text) => (log += text));
  for (let i = 0; i < 100 && !log.includes('Listening'); i++) await sleep(50);
  const connect = `connect(${bridgePort}, '${TOKEN}')`;
  const greeting = `(await ${connect}).welcome.type`;

  const page = await browser.open(`http://127.0.0.1:${allowed}/`);
  const welcome = await page(`(await ${connect}).welcome`);
  assert.equal(welcome.type, 'welcome', JSON.stringify(welcome));
  console.log(`An allowed page connects and gets ${welcome.address}.`);

  const link = await page(`await roundTrips(await ${connect}, '10.228.53.1', 200)`);
  console.log(`A round trip from JavaScript to the gateway takes ${link.toFixed(2)} ms (median of 200).`);
  const outside = await page(`await roundTrips(await ${connect}, '1.1.1.1', 5)`);
  console.log(`A ping from JavaScript to 1.1.1.1 takes ${outside.toFixed(1)} ms.`);
  console.log(`A wrong token gives: ${await page(`await connect(${bridgePort}, 'wrong')`)}`);

  const stranger = await browser.open(`http://127.0.0.1:${foreign}/`);
  const refusal = await stranger(`(await ${connect}).welcome`);
  assert.match(String(refusal), /closed 1006/);
  assert.match(log, new RegExp(`refused a connection from http://127\\.0\\.0\\.1:${foreign}`));
  console.log(`A foreign page with the right token gives: ${refusal}`);

  // This part does not use the bridge. It shows which packet size suits Chrome.
  const [floodPort] = await once(flood.stdout, 'data');
  for (const size of [1500, 4096, 16_384, 65_535]) {
    const { rate, messages } = await page(`await new Promise((resolve) => {
      const socket = new WebSocket('ws://127.0.0.1:${Number(floodPort)}/');
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => socket.send('${size}');
      let bytes = 0, messages = 0, start;
      socket.onmessage = (event) => {
        start ??= performance.now();
        bytes += event.data.byteLength;
        messages++;
        const time = performance.now() - start;
        if (time < 2000) return;
        socket.onmessage = null;
        socket.close();
        resolve({ rate: bytes / time / 1000, messages: messages / time * 1000 });
      };
    })`);
    console.log(`Chrome can receive ${rate.toFixed(0).padStart(4)} MB/s in messages of ${String(size).padStart(5)} bytes (${messages.toFixed(0)} per second).`);
  }

  const upload = await page(`await new Promise((resolve) => {
    const socket = new WebSocket('ws://127.0.0.1:${Number(floodPort)}/');
    const data = new Uint8Array(65535);
    let bytes = 0, start;
    // A message to itself lets the page do other work in between, without the delay of a timer.
    const next = new MessageChannel();
    next.port1.onmessage = () => {
      while (socket.bufferedAmount < 1e6) {
        socket.send(data);
        bytes += data.length;
      }
      const time = performance.now() - start;
      if (time < 2000) return next.port2.postMessage(0);
      resolve((bytes - socket.bufferedAmount) / time / 1000);
      socket.close();
    };
    socket.onopen = () => {
      socket.send('0');
      start = performance.now();
      next.port2.postMessage(0);
    };
  })`);
  console.log(`Chrome can send    ${upload.toFixed(0).padStart(4)} MB/s in messages of 65535 bytes.`);

  assert.equal(await (await browser.worker(extension))(greeting), 'welcome');
  assert.equal(await (await browser.open(`chrome-extension://${extension}/page.html`))(greeting), 'welcome');
  console.log('\nAn extension without any permissions connects, from its background worker and from its page.');

  // Chrome has its own protection. Without a window it cannot ask the user, so it refuses.
  const secure = await browser.open('https://example.com/');
  const blocked = await secure(greeting);
  assert.match(blocked, /closed 1006/);
  console.log(`A public https page that the bridge allows gives: ${blocked}`);
  await browser.send('Browser.grantPermissions', { origin: 'https://example.com', permissions: ['loopbackNetwork'] });
  assert.equal(await secure(greeting), 'welcome');
  console.log('It connects after the user has also given it Chrome\'s "loopback-network" permission.');
} finally {
  for (const program of [browser.process, bridge, flood]) program?.kill();
  for (const server of [site, other]) server.close().closeAllConnections();
  await sleep(1000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit();
