// Node.js in a worker. Its JavaScript is Node's own, and a program in the container makes Linux's calls: see door.ts.
//
// The worker says `{ type: 'exit', status, lastWords }` when the program is over, and `{ type: 'failed', problem }` if it cannot start.

import porterScript from 'porter';
import starterScript from 'starter';
import { triggerUncaughtException } from './bindings/errors.ts';
import { beginMeasuring } from './bindings/performance.ts';
import { changeFolder, markStart, setClock } from './bindings/process.ts';
import { replaceProxy } from './bindings/types.ts';
import { prepare, start as run } from './bootstrap.ts';
import { bytes, call, open, openNothing, view } from './door.ts';
import { environment, SOCKET_VARIABLE, type LoadedProgram } from './environment.ts';
import * as files from './files.ts';
import { clearGlobals } from './globals.ts';
import { wakeUp } from './loop.ts';
import { leave, listen, now, post } from './natives.ts';
import { makeAnswers } from './nowhere.ts';
import { setParentPort } from './parent.ts';
import type { PorterStart } from './porter.ts';
import { RING_HEADER, RING_SIZE } from './ring.ts';
import { replaceError } from './stacks.ts';
import type { NodeStart, StartNode } from './start.ts';
import type { StarterStart } from './starter.ts';
import { STAT, SYS } from './system.ts';
import { decodeUtf8 } from './text.ts';
import { joinOffice, setStarter } from './threads.ts';

const CLOCK_MONOTONIC = 1;

/**
 * Starts the worker that takes what comes. It has to be an ordinary script, or Chrome does not start it from here.
 * It needs this thread until it runs, so nothing may sleep before that.
 */
async function startPorter({ output, errors, first }: Program, texts?: MessagePort): Promise<SharedArrayBuffer> {
  const ring = new SharedArrayBuffer(RING_HEADER + RING_SIZE);
  const ports = [output, ...(errors ? [errors] : []), ...(texts ? [texts] : [])];
  await startHelper('porter', porterScript, { output, errors, texts, first, ring } satisfies PorterStart, ports);
  return ring;
}

/**
 * Takes the doors, so that programs in the container can start another Node, and this one other threads. Returns the
 * socket where the programs ask.
 */
async function startStarter(doors: MessagePort | undefined, execPath: string): Promise<string> {
  const socket = `/tmp/cauldron-node-${[...crypto.getRandomValues(new Uint32Array(4))].map((part) => part.toString(36)).join('')}`;
  const script = new Blob([`(${runCauldronNode})()`], { type: 'text/javascript' });
  const { port1, port2 } = new MessageChannel();
  setStarter(port1);
  await startHelper('starter', starterScript, { doors, script, socket, execPath, node: port2 } satisfies StarterStart, doors ? [doors, port2] : [port2]);
  return doors ? socket : '';
}

/** The helper says something when it runs. */
async function startHelper(name: string, script: string, start: object, ports: MessagePort[]): Promise<void> {
  // A worker from a `blob:` address has the same rules as this one, and shares memory.
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  const worker = new Worker(url, { name });
  worker.postMessage(start, ports);
  await new Promise((done, fail) => Object.assign(worker, { onmessage: done, onerror: fail }));
  URL.revokeObjectURL(url);
}

type Program = Omit<NonNullable<NodeStart['program']>, 'first'> & { first?: Uint8Array };

function openDoor(doors: MessagePort): Program {
  const [input, output, errors] = [new MessageChannel(), new MessageChannel(), new MessageChannel()];
  doors.postMessage(null, [input.port2, output.port2, errors.port2]);
  return { input: input.port1, output: output.port1, errors: errors.port1 };
}

/** Texts that end with a zero, from a file of the kernel. */
function readTexts(path: string): string[] {
  const content = files.readFile(path);
  return typeof content === 'number' ? [] : decodeUtf8(content, 0, content.length).split('\0').slice(0, -1);
}

/** Variables of the program in the container, which has those of the container. */
function readEnv(more: Record<string, string>): string[] {
  const all = readTexts('/proc/self/environ').filter(Boolean);
  const texts = all.filter((text) => !text.startsWith(SOCKET_VARIABLE));
  // A Node that another one has started. The program does not see it, and its children get it again.
  environment.nodeSocket ||= all.find((text) => text.startsWith(SOCKET_VARIABLE))?.slice(SOCKET_VARIABLE.length) ?? '';
  return [...texts.filter((text) => !(text.slice(0, text.indexOf('=')) in more)), ...Object.entries(more).map(([name, value]) => `${name}=${value}`)];
}

async function begin({ doors, texts, args, env, execPath, parent, starter, thread, ...start }: NodeStart): Promise<void> {
  const program = start.program ?? (doors && openDoor(doors));
  const ring = program && await startPorter(program, texts);
  if (starter) setStarter(starter);
  else environment.nodeSocket = await startStarter(doors, execPath);
  environment.thread = thread;
  if (thread) {
    environment.nodeSocket = thread.nodeSocket;
    joinOffice(thread);
  }
  replaceError();
  replaceProxy();
  const main = (globalThis as { cauldronProgram?: LoadedProgram }).cauldronProgram;
  clearGlobals();
  prepare();
  if (program && ring) open({ input: program.input, ring }, () => leave(137, 'Its program in the container has ended'));
  else openNothing(makeAnswers(bytes, texts));
  call(SYS.clock_gettime, CLOCK_MONOTONIC, STAT);
  const offset = Number(view.getBigInt64(STAT, true)) * 1000 + Number(view.getBigInt64(STAT + 8, true)) / 1e6 - now();
  setClock(offset);
  markStart();
  beginMeasuring(offset);
  if (thread) changeFolder(thread.folder);
  environment.program = thread ? { args: [execPath], env: thread.env, file: execPath, main: undefined } : { args: args ?? readTexts('/proc/self/cmdline'), env: readEnv(env), file: execPath, main };
  if (parent) setParentPort(parent);
  environment.execPath = execPath;
  run();
}

listen('unhandledrejection', (event) => {
  event.preventDefault();
  environment.onRejection(0, event.promise, event.reason);
  wakeUp();
});
listen('rejectionhandled', (event) => {
  environment.onRejection(1, event.promise, undefined);
  wakeUp();
});
listen('error', (event) => {
  event.preventDefault();
  triggerUncaughtException(event.error, false);
});

const startNode: StartNode = (start) => {
  begin(start).catch((error) => {
    // Nobody else would tell the program in the container.
    start.program?.input.postMessage(null);
    post({ type: 'failed', problem: String(error?.stack ?? error?.message ?? error) });
  });
};
Object.assign(globalThis, { startNode, storeFiles: files.storeFiles });
