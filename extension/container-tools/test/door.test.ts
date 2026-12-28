// The door between a worker with foreign code and a program in the container. The programs here are a stand-in for it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, test } from 'node:test';
import type { Program } from '../api.ts';
import { serveDoors, WINDOW } from '../door/door.ts';

let running = 0;
/** Open ones would keep this process alive. */
const workers = new Set<MessagePort>();
afterEach(() => workers.forEach((doors) => doors.close()));
/** A program of this computer, in the shape of one in a container. */
function run(script: string): Program {
  const child = spawn(process.execPath, ['-e', script]);
  running++;
  const web = (stream: Readable) => Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  return {
    stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    stdout: web(child.stdout).pipeThrough(new TransformStream({ transform: (data, to) => to.enqueue(new Uint8Array(data)) })),
    stderr: web(child.stderr),
    ended: new Promise((resolve) => child.on('close', (code, signal) => (running--, resolve({ code, signal })))),
    pid: Promise.resolve(child.pid!),
    kill: (signal) => void child.kill(signal as NodeJS.Signals),
  };
}
const ECHO = 'process.stdin.pipe(process.stdout)';
const bytes = (text: string) => new TextEncoder().encode(text);
const isOver = async () => {
  for (let tries = 0; running && tries < 100; tries++) await sleep(50);
  assert.equal(running, 0);
};

function worker(script: string | (() => Promise<Program>)) {
  const { port1: doors, port2 } = new MessageChannel();
  workers.add(doors);
  serveDoors(port2, typeof script === 'string' ? async () => run(script) : script);
  const open = () => {
    const channels = [new MessageChannel(), new MessageChannel(), new MessageChannel()];
    const [input, output, errors] = channels.map(({ port1 }) => port1) as [MessagePort, MessagePort, MessagePort];
    const listen = (port: MessagePort) => {
      const got: unknown[] = [];
      port.onmessage = ({ data }) => void got.push(data);
      return got;
    };
    const [taken, got, said] = [input, output, errors].map(listen) as [unknown[], unknown[], unknown[]];
    const closed = new Promise<void>((resolve) => output.addEventListener('close', () => resolve()));
    doors.postMessage(null, channels.map(({ port2 }) => port2));
    return { input, output, taken, got, said, closed };
  };
  return { doors, open };
}
const textOf = (got: unknown[]) => got.filter((one) => one instanceof Uint8Array).map((one) => new TextDecoder().decode(one)).join('');
const sizeOf = (got: unknown[]) => (got as Uint8Array[]).reduce((sum, { length }) => sum + length, 0);

test('bytes go in and come out, and the worker hears what the program has taken', async () => {
  const { open } = worker(`${ECHO}; console.error('ready')`);
  const { input, taken, got, said, closed } = open();
  input.postMessage(bytes('hello'));
  while (textOf(got) !== 'hello' || textOf(said) !== 'ready\n') await sleep(10);
  assert.deepEqual(taken, [5]);
  input.close();
  await closed;
  await isOver();
});

test('the worker cannot say what runs: anything but bytes ends the program', async () => {
  for (const message of [{ command: ['sh'] }, 'sh', ['sh'], null, new ArrayBuffer(1), new Uint8Array(), 1, new Uint8Array(WINDOW + 1)]) {
    const { input, closed } = worker(ECHO).open();
    input.postMessage(message);
    await closed;
  }
  for (const message of [1, -1, 0.5, null, bytes('x')]) {
    const { output, closed } = worker(ECHO).open();
    // The door listens there as soon as the program runs.
    await sleep(50);
    output.postMessage(message);
    await closed;
  }
  const { doors } = worker(() => Promise.reject(new Error('started')));
  const { port1, port2 } = new MessageChannel();
  const answer = new Promise((resolve) => (port1.onmessage = ({ data }) => resolve(data)));
  doors.postMessage({ command: ['sh'] }, [port2]);
  assert.equal(await answer, 'A program needs three ports');
  doors.close();
  await isOver();
});

test('a program that writes without end waits for the worker', async () => {
  const { doors, open } = worker('const more = () => process.stdout.write(Buffer.alloc(1 << 16), more); more()');
  const { output, got } = open();
  while (sizeOf(got) < WINDOW) await sleep(10);
  await sleep(200);
  assert.equal(sizeOf(got), WINDOW);
  output.postMessage(1000);
  while (sizeOf(got) < WINDOW + 1000) await sleep(10);
  await sleep(100);
  assert.equal(sizeOf(got), WINDOW + 1000);
  // It does not read its input, so the end of that does not end it.
  doors.close();
  await isOver();
});

test('what the program does not read stays small', async () => {
  const { open } = worker('setInterval(() => {}, 1000)');
  const { input, taken, closed } = open();
  let isClosed = false;
  void closed.then(() => (isClosed = true));
  for (let sent = 0; !isClosed && sent < 64; sent++) {
    input.postMessage(new Uint8Array(WINDOW / 4));
    await sleep(5);
  }
  assert.ok(taken.length < 8);
  await closed;
  await isOver();
});

test('the end of the program is the last message, and a reason if there is none', async () => {
  const one = worker('process.stdout.write("bye")').open();
  await one.closed;
  assert.equal(textOf(one.got), 'bye');
  assert.equal(one.got.at(-1), null);
  const two = worker(() => Promise.reject(new Error('The project does not run'))).open();
  await two.closed;
  assert.deepEqual(two.got, ['The project does not run']);
  await isOver();
});

test('a worker has at most 32 programs, and a closed one makes room', async () => {
  const { doors, open } = worker(ECHO);
  const all = Array.from({ length: 32 }, open);
  const last = open();
  await last.closed;
  assert.deepEqual(last.got, ['There are 32 programs already']);
  all[0]!.input.close();
  await all[0]!.closed;
  const next = open();
  next.input.postMessage(bytes('x'));
  while (textOf(next.got) !== 'x') await sleep(10);
  doors.close();
  await isOver();
});
