// Programs in a container connect to a server of Node's `net` that runs outside of it. This needs the engine and the
// machine, see tools/build.sh, and an image, which comes through $CAULDRON_MIRROR.

import { deepEqual, equal, match } from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { startContainer, type Container } from '../../debugging/test/container.ts';
import { nodeApi } from '../bundle.ts';

let folder: string;
let container: Container;
let ours: typeof import('./servers.ts');

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'node-api-container-'));
  await using build = await rolldown({ input: join(import.meta.dirname, 'servers.ts'), ...nodeApi() });
  const file = join(folder, 'servers.mjs');
  await build.write({ file, format: 'esm', codeSplitting: false });
  ours = await import(pathToFileURL(file).href);
  container = await startContainer({ folder: join(folder, 'engine'), image: 'node:24-alpine' });
  ours.setHost(container.host);
}, { timeout: 180_000 });

after(async () => {
  await container?.close();
  await rm(folder, { recursive: true, force: true });
});

/** Runs a script for Node in the container. */
async function run(script: string, ...args: string[]): Promise<string> {
  const { ended, stdout, stderr } = container.environment.spawn('node', ['-e', script, ...args], { cwd: '/' });
  const [output, errors] = await Promise.all([new Response(stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(), new Response(stderr as ReadableStream<Uint8Array<ArrayBuffer>>).text()]);
  await ended;
  return (output + errors).trim();
}

/** Says something, and prints what comes back. */
const SAY = `
  const socket = require('node:net').connect(process.argv[1], () => socket.end(process.argv[2]));
  socket.on('error', (error) => console.log(error.code)).pipe(process.stdout);
`;

test('programs talk to a server outside', { timeout: 120_000 }, async () => {
  const { server, heard, errors, closed } = await ours.shout('/tmp/shout.sock');
  equal(await run("console.log(require('fs').statSync('/tmp/shout.sock').mode.toString(8))"), '140600');
  deepEqual(await Promise.all(['one', 'two', 'three'].map((word) => run(SAY, '/tmp/shout.sock', word))), ['ONE', 'TWO', 'THREE']);

  // Much more than fits on the way, in both directions at once.
  const LARGE = `
    const text = 'abcdefgh'.repeat(1 << 18);
    let length = 0, isRight = true;
    const socket = require('node:net').connect(process.argv[1], () => socket.end(text));
    socket.on('data', (data) => { isRight &&= data.toString() === text.toUpperCase().slice(length, length += data.length); });
    socket.on('end', () => console.log(length, isRight));
  `;
  equal(await run(LARGE, '/tmp/shout.sock'), `${8 << 18} true`);
  deepEqual(heard.toSorted((a, b) => a - b), [3, 3, 5, 8 << 18]);
  deepEqual(errors, []);

  // The file goes with the server.
  server.close();
  await closed;
  match(await run(SAY, '/tmp/shout.sock', 'anybody'), /^(ENOENT|ECONNREFUSED)$/);
});

test('says why it cannot listen', { timeout: 60_000 }, async () => {
  await run("require('fs').writeFileSync('/tmp/file', 'mine')");
  equal(await ours.fail('/tmp/file'), 'EADDRINUSE');
});

test('programs connect to a server on a port that is free there', { timeout: 60_000 }, async () => {
  const [one, two] = [await ours.shout(0), await ours.shout(0)];
  const [first, second] = [one, two].map(({ server }) => (server.address() as AddressInfo).port);
  equal(first !== second, true);
  deepEqual(await Promise.all([run(SAY, String(first), 'hello'), run(SAY, String(second), 'there')]), ['HELLO', 'THERE']);
  equal(await ours.fail(first!), 'EADDRINUSE');
  const script = "const { createServer } = require('node:net'); createServer().on('error', ({ code }) => console.log(code)).listen(Number(process.argv[1]), '127.0.0.1')";
  equal(await run(script, String(first)), 'EADDRINUSE');

  one.server.close();
  await one.closed;
  equal(await run(SAY, String(first), 'late'), 'ECONNREFUSED');
  const again = await ours.shout(first!);
  equal(await run(SAY, String(first), 'again'), 'AGAIN');
  again.server.close();
  two.server.close();
});

test('a port of a program is taken', { timeout: 60_000 }, async () => {
  const { ended, stdout, stderr, kill } = container.environment.spawn('node', ['-e', "require('node:net').createServer().listen(4000, '127.0.0.1', () => console.log('up'))"], { cwd: '/' });
  await stdout.getReader().read();
  equal(await ours.fail(4000), 'EADDRINUSE');
  kill();
  await Promise.all([ended, stderr.cancel()]);
});

test('the server ends with the container', { timeout: 60_000 }, async () => {
  const { closed } = await ours.shout('/tmp/last.sock');
  await container.docker.containers.stop(container.environment.container, { timeout: 0 });
  await closed;
});
