// A worker that starts another Node when a program in the container asks for one.
//
// `process.execPath` is a small program of ours, the `node` of cli/tools/programs/src/calls.rs. Whoever starts it gets an
// ordinary process, with its open files, variables and signals. It makes the calls for a Node that runs in a worker of
// the page, as the first one does. The first one may sleep until its child has ended, so this worker does the starting.
//
// One of our programs always waits in the container, at a socket whose name the variable CAULDRON_NODE has. When a
// `node` comes there, it copies the bytes between that and the door, and the next one waits.
//
// It also starts and ends the threads of `worker_threads`: a thread may start another one and then sleep until that one
// has done something. Each thread has a program of its own in the container.

import { Office } from './office.ts';
import type { NodeStart } from './start.ts';
import type { FromStarter, ThreadStart, ToStarter } from './threads.ts';

export interface StarterStart {
  /** Without them, there is no container, and only other threads. */
  doors: MessagePort | undefined;
  /** To the Node that has started this. */
  node: MessagePort;
  /** The whole script of worker.ts. */
  script: Blob;
  /** The path of the socket. */
  socket: string;
  execPath: string;
}

/** What each program says first: its length, its kind and two numbers. */
const HELLO = 1;
const HELLO_SIZE = 16;
const LISTEN = 3;
const REFUSE = 4;
/** The door has 32 programs for a window. One is that of the first Node, and one always waits. */
const MOST = 30;
/** So long until the next attempt when there is no program: something else has used them up. In milliseconds. */
const PAUSE = 500;
/**
 * A Node that is over has told its program how to end, and that ends it. But this is on its way through another port
 * than the end that comes from here, and either can be the first. So the program has this time. In milliseconds.
 */
const TIME_FOR_LAST_CALL = 2000;

function frame(kind: number, text: string): Uint8Array<ArrayBuffer> {
  const content = new TextEncoder().encode(text);
  const all = new Uint8Array(8 + content.length);
  const numbers = new DataView(all.buffer);
  numbers.setUint32(0, 4 + content.length, true);
  numbers.setUint32(4, kind, true);
  all.set(content, 8);
  return all;
}

function join(one: Uint8Array, other: Uint8Array): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(one.length + other.length);
  all.set(one);
  all.set(other, one.length);
  return all;
}

interface Program {
  input: MessagePort;
  output: MessagePort;
  /** Stays here. The other two go to the worker, and this is how the program can still be ended without it. */
  errors: MessagePort;
  first?: Uint8Array<ArrayBuffer>;
}

/** A thread of a Node. The first one has no number, and this ends it only if it is a child of ours. */
interface Member {
  port: MessagePort;
  end(): void;
}

/** A Node with all its threads. */
class Family {
  readonly members = new Map<number, Member>();
  /** Shared objects that somebody has still to take. */
  readonly #objects = new Map<number, unknown>();
  readonly #start: (family: Family, start: ThreadStart) => void;
  #office: Office | undefined;

  constructor(start: (family: Family, start: ThreadStart) => void) {
    this.#start = start;
  }

  add(thread: number, member: Member): void {
    this.members.set(thread, member);
    for (const [key, value] of this.#objects) member.port.postMessage({ type: 'object', key, value } satisfies FromStarter);
    member.port.onmessage = ({ data }: MessageEvent<ToStarter>) => {
      switch (data.type) {
        case 'office':
          this.#office = new Office(data.memory);
          break;
        case 'object':
          this.#objects.set(data.key, data.value);
          this.#tellOthers(thread, data);
          break;
        case 'drop':
          for (const key of data.keys) this.#objects.delete(key);
          this.#tellOthers(thread, data);
          break;
        case 'start':
          this.#start(this, data.start);
          break;
        case 'stop':
          this.end(data.thread, 1);
          break;
      }
    };
  }

  #tellOthers(thread: number, message: FromStarter): void {
    for (const [other, { port }] of this.members) if (other !== thread) port.postMessage(message);
  }

  /** Ends a thread, and tells the others. */
  end(thread: number, status: number, problem?: string): void {
    const member = this.members.get(thread);
    if (!member) return;
    this.members.delete(thread);
    // First the ports, so that it is not in the middle of something in the shared memory.
    this.#office!.endThread(thread);
    member.end();
    this.#tellOthers(thread, { type: 'ended', thread, status, problem });
  }

  /** The first thread is over, and so are all. */
  endAll(): void {
    for (const { end } of this.members.values()) end();
    this.members.clear();
  }
}

self.onmessage = ({ data: { doors, script, socket, execPath, node } }: MessageEvent<StarterStart>) => {
  const url = URL.createObjectURL(new Blob([script, ';onmessage = ({ data }) => startNode(data);'], { type: 'text/javascript' }));
  let running = 0;

  function openProgram(): Program {
    const [input, output, errors] = [new MessageChannel(), new MessageChannel(), new MessageChannel()];
    doors!.postMessage(null, [input.port2, output.port2, errors.port2]);
    return { input: input.port1, output: output.port1, errors: errors.port1 };
  }

  function wait(): void {
    const program = openProgram();
    const { input, output } = program;
    let got = new Uint8Array();
    let isListening = false;
    const again = () => {
      output.onmessage = null;
      setTimeout(wait, PAUSE);
    };
    output.onmessage = ({ data }: MessageEvent<Uint8Array | string | null>) => {
      if (!(data instanceof Uint8Array)) return again();
      output.postMessage(data.length);
      got = join(got, data);
      if (!isListening && got.length >= HELLO_SIZE) {
        got = got.subarray(HELLO_SIZE);
        input.postMessage(frame(LISTEN, socket));
        isListening = true;
      }
      if (!isListening || got.length < HELLO_SIZE) return;
      // Somebody has come. A container that says anything else gets no worker for it: each one needs a lot of memory.
      if (new DataView(got.buffer, got.byteOffset).getUint32(4, true) !== HELLO) {
        input.postMessage(null);
        return again();
      }
      if (running === MOST) {
        input.postMessage(frame(REFUSE, `Resource temporarily unavailable (EAGAIN): ${MOST} of them run already in this window`));
        return again();
      }
      // All other bytes go to the new worker.
      output.onmessage = null;
      start({ ...program, first: got.slice() });
      wait();
    };
  }

  /** A worker with a Node or a thread. `whenOver` hears of an end that it did not ask for. */
  function run(program: Program | undefined, more: Partial<NodeStart>, whenOver: (status: number, problem?: string) => void, say?: (text: string) => void): () => void {
    const worker = new Worker(url, { name: 'node' });
    const decoder = new TextDecoder();
    if (program) {
      program.errors.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!(data instanceof Uint8Array)) return;
        say?.(decoder.decode(data, { stream: true }));
        program.errors.postMessage(data.length);
      };
    }
    let isOver = false;
    running++;
    const stop = (patience: number) => {
      if (isOver) return;
      isOver = true;
      worker.terminate();
      // The process in the container ends with its worker. Chrome does not tell the door that the worker's ports are gone.
      const endProgram = () => program?.errors.postMessage(null);
      if (patience) setTimeout(endProgram, patience);
      else endProgram();
      running--;
    };
    const end = () => stop(0);
    worker.onmessage = ({ data }) => {
      if (isOver) return;
      stop(data.type === 'exit' ? TIME_FOR_LAST_CALL : 0);
      whenOver(data.type === 'exit' ? data.status : 1, data.problem);
    };
    worker.onerror = ({ message }) => {
      if (isOver) return;
      end();
      whenOver(1, message);
    };
    const start: NodeStart = { execPath, env: {}, ...more, program: program && { input: program.input, output: program.output, first: program.first } };
    worker.postMessage(start, [start.starter!, ...(program ? [program.input, program.output] : [])]);
    return end;
  }

  function start(program: Program): void {
    const family = new Family(startThread);
    const { port1, port2 } = new MessageChannel();
    const end = run(program, { starter: port2 }, () => family.endAll());
    family.add(0, { port: port1, end });
  }

  function startThread(family: Family, thread: ThreadStart): void {
    const { port1, port2 } = new MessageChannel();
    if (running >= MOST) {
      family.add(thread.thread, { port: port1, end() {} });
      return family.end(thread.thread, 1, `${MOST} programs and threads run already in this window`);
    }
    const say = (text: string) => family.members.get(0)?.port.postMessage({ type: 'text', text } satisfies FromStarter);
    const whenOver = (status: number, problem?: string) => family.end(thread.thread, status, problem);
    const end = run(doors && openProgram(), { starter: port2, thread }, whenOver, say);
    family.add(thread.thread, { port: port1, end });
  }

  new Family(startThread).add(0, { port: node, end() {} });
  if (doors) wait();
  self.postMessage('ready');
};
