// The page's way to the network, with the real cauldron-bridge. `node bridge/build.mjs native` builds it, and
// `bridge/client/build.sh` its end in the browser.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BlockedError } from '../../machine/src/way-out.ts';
import { BridgeWayOut } from '../../machine/src/way-out-bridge.ts';
import { builtBridge } from '../bridge.ts';
import { startServer } from '../serve.ts';
import { listen, request, start } from './helpers.ts';

const root = path.join(import.meta.dirname, '../..');
const program = builtBridge();
const skip = !program ? 'cauldron-bridge is not built' : !existsSync(path.join(root, 'bridge/client/build/bridge-client.wasm')) && 'its end in the browser is not built';

const HELLO = JSON.stringify({ type: 'hello', version: 1, token: '' });

/** What the bridge answers, or the event that ends the WebSocket. */
async function hello(url: string, origin: string): Promise<string> {
  const socket = new WebSocket(url, { headers: { origin } } as never);
  socket.onopen = () => socket.send(HELLO);
  const answer = await new Promise<string>((resolve) => {
    socket.onmessage = ({ data }) => resolve(JSON.parse(data).type);
    socket.onerror = () => resolve('refused');
    socket.onclose = ({ code }) => resolve(`closed ${code}`);
  });
  socket.close();
  return answer;
}

/** The page's end of the link, as a container uses it. */
function openWay(t: TestContext, origin: string): BridgeWayOut {
  const url = `${origin.replace('http', 'ws')}/bridge`;
  const way = new BridgeWayOut({ url, token: '', open: (url) => new WebSocket(url, { headers: { origin } } as never) });
  t.after(() => way.close());
  return way;
}

/** The processes that another one has started. */
const childrenOf = (pid: number) =>
  execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).split('\n').map((line) => line.trim().split(/\s+/))
    .filter(([, parent]) => Number(parent) === pid).map(([child, , command]) => ({ pid: Number(child), command }));

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 10_000; !(await check()); await sleep(50)) assert.ok(Date.now() < end, what);
}

test('only the page itself gets to the bridge, and needs no token', { skip, timeout: 60_000 }, async (t) => {
  const { origin, port } = await start(t, { bridge: program });
  const url = `ws://cauldron.localhost:${port}/bridge`;
  assert.equal(await hello(url, origin), 'welcome');
  assert.equal((await request(`${origin}/bridge`)).status, 204);

  for (const other of ['https://example.com', `http://8080.cauldron.localhost:${port}`, `http://webview-1ab2.cauldron.localhost:${port}`, `http://localhost:${port}`, 'null', '']) {
    assert.equal(await hello(url, other), 'refused', other);
  }
  // A page can point its own name at this PC, and a preview has a name of its own.
  assert.equal(await hello(`ws://127.0.0.1:${port}/bridge`, origin), 'refused');
  assert.equal(await hello(`ws://8080.cauldron.localhost:${port}/bridge`, origin), 'refused');
  assert.equal(await hello(`ws://cauldron.localhost:${port}/other`, origin), 'refused');
});

test('without the bridge, the page hears that there is none', async (t) => {
  const { origin, port } = await start(t);
  assert.equal((await request(`${origin}/bridge`)).status, 404);
  assert.equal(await hello(`ws://cauldron.localhost:${port}/bridge`, origin), 'refused');
});

test('containers reach what is allowed, but never the server', { skip, timeout: 60_000 }, async (t) => {
  const other = await listen(t, (_, response) => response.end('hello'));
  const { origin, port } = await start(t, { bridge: program, allow: ['127.0.0.1'] });
  const way = openWay(t, origin);
  const { readable, writable } = await way.connect({ address: '127.0.0.1', port: Number(new URL(other).port) });
  await writable.getWriter().write(new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n'));
  assert.match(await new Response(readable).text(), /^HTTP\/1\.1 200 OK[^]*hello$/);
  await assert.rejects(way.connect({ address: '127.0.0.1', port }), BlockedError);
});

test('private addresses are out of reach unless somebody allows them', { skip, timeout: 60_000 }, async (t) => {
  const { origin } = await start(t, { bridge: program });
  await assert.rejects(openWay(t, origin).connect({ address: '127.0.0.1', port: 80 }), BlockedError);
});

test('an option that makes no sense is an error at once', { skip, timeout: 60_000 }, async () => {
  await assert.rejects(startServer({ port: 0, bridge: program, allow: ['nas.local'] }), /nas\.local/);
  await assert.rejects(startServer({ port: 0, bridge: path.join(root, 'nothing') }), /ENOENT/);
});

test('the bridge starts again when it has ended, and ends with the server', { skip, timeout: 60_000 }, async (t) => {
  const server = spawn(process.execPath, ['server/serve.ts', '--port', '0'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const [line] = await once(createInterface({ input: server.stdout }), 'line');
  const { origin } = new URL(/http:\S+/.exec(line)![0]);
  const bridge = () => childrenOf(server.pid!).find(({ command }) => command?.endsWith('cauldron-bridge'))?.pid;
  const way = openWay(t, origin);
  await until('the link', () => way.isUp);

  const first = bridge()!;
  process.kill(first, 'SIGKILL');
  await until('another bridge', () => bridge() !== undefined && bridge() !== first && way.isUp);

  const second = bridge()!;
  server.kill('SIGKILL');
  await until('the end of the bridge', () => {
    try {
      return !process.kill(second, 0);
    } catch {
      return true;
    }
  });
});
