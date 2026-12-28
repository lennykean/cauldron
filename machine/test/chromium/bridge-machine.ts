// Tests containers that use the real cauldron-bridge: in Chrome, with the whole machine.
//   node test/chromium/bridge-machine.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';
import { imagesFolder } from '../../cli/images.ts';
import { CODE } from '../../src/dns-message.ts';
import type { BridgeState } from '../../src/machine.ts';
import { TOKEN, missing, serveNames, startBridge } from '../bridge.ts';
import type { Calls } from './bridge-machine-page.ts';

limitThisScript({ megabytes: 4000, seconds: 120 });
if (missing) {
  console.log(`SKIPPED: ${missing}`);
  process.exit();
}

/** Calls a function in the page. */
type Call = <Name extends keyof Calls>(name: Name, ...args: Parameters<Calls[Name]>) => Promise<Awaited<ReturnType<Calls[Name]>>>;

/** What a visitor of this port gets, or the code of the error. */
function visit(port: number): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = net.connect(port, '127.0.0.1').setEncoding('utf8');
  socket.once('data', (text) => {
    resolve(`${text}`);
    socket.destroy();
  });
  socket.on('error', (error) => resolve((error as NodeJS.ErrnoException).code!));
  return promise;
}

/** A port that nobody uses. */
async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const page = fileURLToPath(new URL('./bridge-machine-page.ts', import.meta.url));
const dist = await buildFiles({ more: [page] });
dist.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="bridge-machine-page.js"></script>'));
const server = await startServer({ dist, rootfs: imagesFolder()! });
const names = await serveNames(({ name }) => (name === 'example.com' ? { code: CODE.ok, records: ['93.184.216.34'] } : { code: CODE.noSuchName }));
const args = ['--allow', '127.0.0.1', '--dns', names.address];
let bridge = await startBridge(args, { origin: server.url });
const web = createServer((_request, response) => response.end('hello from this PC')).listen(0, '127.0.0.1');
const chrome = await startChrome();
console.log(chrome.version);
try {
  const { evaluate } = await chrome.openPage(`${server.url}/dist/index.html`, {
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
  });
  const call: Call = (name, ...args) => evaluate(`calls.${name}(...${JSON.stringify(args)})`);
  /** Waits until `onBridge` has said this. */
  const waitFor = async (isIt: (state: BridgeState | null) => boolean) => {
    for (let tries = 0; ; tries++) {
      const states = await call('states');
      if (states.length && isIt(states.at(-1)!)) return states.at(-1)!;
      assert.ok(tries < 400, `The last state is ${JSON.stringify(states.at(-1))}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const url = `http://host.docker.internal:${(web.address() as AddressInfo).port}/`;
  const published = await freePort();
  await call('start', published);

  assert.notEqual((await call('run', ['wget', '-qO-', url])).code, 0);
  const [off] = await call('refusals');
  assert.match(off!.message, /^This app tried to reach this PC \(host\.docker\.internal\) on port \d+\.$/);
  assert.equal(off!.advice, 'To allow it, turn on cauldron-bridge, started with --allow 127.0.0.1.');
  assert.equal(await visit(published), 'ECONNREFUSED');
  console.log('ok  without the bridge, containers do not reach this PC, and the user learns why');

  await call('useBridge', { url: bridge.url, token: 'not the right token' });
  assert.equal((await waitFor((state) => state?.status === 'off'))!.problem, 'wrongToken');
  assert.notEqual((await call('run', ['wget', '-qO-', 'http://example.com:8080/'])).code, 0);
  assert.match((await call('refusals'))[0]!.advice, /does not accept this token/);
  console.log('ok  with a wrong token, the user learns that');

  await call('useBridge', { url: bridge.url, token: TOKEN });
  await waitFor((state) => state?.status === 'on');
  assert.deepEqual(await call('run', ['wget', '-qO-', url]), { code: 0, stdout: 'hello from this PC', stderr: '' });
  assert.match((await call('run', ['nslookup', 'example.com'])).stdout, /Address: 93\.184\.216\.34/);
  assert.match((await call('run', ['nslookup', 'missing.example.com'])).stdout, /NXDOMAIN/);
  await call('serve');
  assert.equal(await visit(published), 'hello from the container\n');
  assert.deepEqual(await call('refusals'), []);
  console.log('ok  with the bridge, a container that already runs reaches servers, names work, and its port opens on this PC');

  await bridge.stop();
  await waitFor((state) => state?.status !== 'on');
  assert.equal(await visit(published), 'ECONNREFUSED');
  const start = performance.now();
  bridge = await startBridge(args, { origin: server.url, port: bridge.port });
  await waitFor((state) => state?.status === 'on');
  await call('serve');
  assert.equal(await visit(published), 'hello from the container\n');
  console.log(`ok  the bridge starts again, and everything works again after ${((performance.now() - start) / 1000).toFixed(1)} s`);

  await call('useBridge', null);
  await waitFor((state) => state === null);
  assert.equal(await visit(published), 'ECONNREFUSED');
  // Not the same address as before, because nobody wants to read the same twice.
  assert.notEqual((await call('run', ['wget', '-qO-', 'http://example.com:8081/'])).code, 0);
  assert.equal((await call('refusals'))[0]?.advice, 'Turn on cauldron-bridge to allow it.');
  console.log('ok  without the bridge again, the port is closed');
  await call('stop');
} finally {
  await chrome.close();
  await bridge.stop('SIGKILL');
  names.close();
  web.close();
  server.close();
}
process.exit();
