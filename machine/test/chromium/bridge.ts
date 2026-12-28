// Tests the way out through cauldron-bridge in Chrome, in a worker of a page, as in reality.
//   node test/chromium/bridge.ts            check that it works
//   node test/chromium/bridge.ts --speed    also measure, in Chrome and in Node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';
import { platform } from '../../src/platform-node.ts';
import { TOKEN, describe, missing, serveTcp, startBridge } from '../bridge.ts';
import type { Calls } from './bridge-worker.ts';

limitThisScript({ megabytes: 4000, seconds: 300 });
if (missing) {
  console.log(`SKIPPED: ${missing}`);
  process.exit();
}

/** Calls a function in the worker. */
type Call = <Name extends keyof Calls>(name: Name, ...argument: Parameters<Calls[Name]>) => Promise<Awaited<ReturnType<Calls[Name]>>>;

/** The physical memory of a process in MB. */
const memoryOf = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', `${pid}`])) / 1000;

/** The process of the page: among those that we started, the renderer with the most memory. */
function findRenderer(): number {
  const lines = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command=']).toString().trim().split('\n');
  const all = lines.map((line) => {
    const [pid, parent, memory] = line.trim().split(/\s+/, 3).map(Number) as [number, number, number];
    return { pid, parent, memory, isRenderer: line.includes('--type=renderer') };
  });
  const ours = new Set([process.pid]);
  for (let size = 0; size !== ours.size; ) {
    size = ours.size;
    for (const { pid, parent } of all) if (ours.has(parent)) ours.add(pid);
  }
  return all.filter(({ pid, isRenderer }) => isRenderer && ours.has(pid)).sort((a, b) => b.memory - a.memory)[0]!.pid;
}

async function check(call: Call): Promise<void> {
  const data = randomBytes(50_000_000);
  const download = await serveTcp((socket) => void socket.end(data));
  assert.equal(await call('download', download.port), describe(data));
  console.log('ok  a download of 50 MB');

  const upload = await serveTcp(async (socket) => {
    const chunks: Buffer[] = [];
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) chunks.push(chunk);
    socket.end(describe(Buffer.concat(chunks)));
  });
  const [received, sent] = await call('upload', upload.port);
  assert.equal(received, sent);
  console.log('ok  an upload of 30 MB');

  const socket = net.connect(await call('publish'), '127.0.0.1');
  socket.end(data);
  const answer: Buffer[] = [];
  for await (const chunk of socket) answer.push(chunk);
  assert.equal(describe(Buffer.concat(answer)), describe(data));
  console.log('ok  a published port, and 50 MB through it in both directions');

  download.close();
  upload.close();
  assert.deepEqual(await call('refusals', download.port), ['ECONNREFUSED', 'EHOSTUNREACH']);
  assert.equal(await call('ping'), true);
  console.log('ok  refused, blocked, ping');
}

async function measure(call: Call, pid: number): Promise<void> {
  const flood = await serveTcp((socket) => {
    const chunk = Buffer.alloc(256 * 1024);
    const more = () => {
      while (socket.writable && socket.write(chunk));
    };
    socket.on('drain', more).resume();
    more();
  });
  const drain = await serveTcp((socket) => void socket.resume());
  const echo = await serveTcp((socket) => void socket.pipe(socket));
  const speed = async (name: 'speedDown' | 'speedUp', port: number) => {
    const results: number[] = [];
    for (let i = 0; i < 3; i++) results.push(await call(name, { port, seconds: 2 }));
    return results.map((result) => result.toFixed(0)).join(', ');
  };
  console.log(`down: ${await speed('speedDown', flood.port)} MB/s`);
  console.log(`up: ${await speed('speedUp', drain.port)} MB/s`);
  const { median, slow } = await call('timeToOpen', { port: echo.port, count: 300 });
  console.log(`to open a connection: ${median.toFixed(2)} ms, the slowest of 100 ${slow.toFixed(2)} ms`);
  const before = memoryOf(pid);
  const time = await call('hold', { port: echo.port, count: 1000 });
  const idle = memoryOf(pid);
  const answer = await call('useHeld');
  const used = memoryOf(pid);
  console.log(`1000 connections: ${time.toFixed(0)} ms to open and try them, 100 at a time, ${answer.toFixed(0)} ms for an answer from all`);
  console.log(`memory: ${before.toFixed(0)} MB before, ${idle.toFixed(0)} MB with them, ${used.toFixed(0)} MB after using them again`);
  await call('letGo');
  for (const { close } of [flood, drain, echo]) close();
}

/** The same worker in Node. */
function startNode(): Call {
  const worker = platform.startWorker('bridge-worker', { base: import.meta.url });
  let last = 0;
  const waiting = new Map<number, PromiseWithResolvers<any>>();
  worker.listen(({ id, result, error }) => {
    if (error) waiting.get(id)!.reject(new Error(error));
    else waiting.get(id)!.resolve(result);
  });
  return (name, ...[argument]) => {
    const answer = Promise.withResolvers<any>();
    waiting.set(++last, answer);
    worker.post({ id: last, name, argument });
    return answer.promise;
  };
}

const wantsSpeed = process.argv.includes('--speed');
const page = (name: string) => fileURLToPath(new URL(`./${name}.ts`, import.meta.url));
const dist = await buildFiles({ more: [page('bridge-page'), page('bridge-worker')] });
dist.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="bridge-page.js"></script>'));
const server = await startServer({ dist });
const bridge = await startBridge(['--allow', '127.0.0.1'], { origin: server.url });
const chrome = await startChrome();
console.log(chrome.version);
try {
  const { evaluate } = await chrome.openPage(`${server.url}/dist/index.html`, {
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
  });
  const call: Call = (name, ...[argument]) => evaluate(`call(${JSON.stringify(name)}, ${JSON.stringify(argument)})`);
  assert.equal((await call('start', { url: bridge.url, token: TOKEN })).status, 'on');
  await check(call);
  if (wantsSpeed) {
    await measure(call, findRenderer());
    console.log(`\nNode ${process.version}`);
    const inNode = startNode();
    await inNode('start', { url: bridge.url, token: TOKEN, origin: server.url });
    await measure(inNode, process.pid);
    await inNode('stop');
  }
  await bridge.stop();
  let state = await call('state');
  for (let i = 0; state.status !== 'off' && i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = await call('state');
  }
  assert.equal(state.problem, 'unreachable');
  assert.ok(state.message.includes(`--origin ${server.url}`), state.message);
  console.log('ok  the bridge stops, and the page says how to start it');
} finally {
  await chrome.close();
  await bridge.stop('SIGKILL');
  server.close();
}
process.exit();
