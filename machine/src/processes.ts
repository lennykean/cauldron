// The processes that run, and what has happened to them, as the kernel tells it.
// docs/machine.md has the layout of its records, under "What runs".

import type { Kernel } from './kernel.ts';
import type { Sources } from './live.ts';

const PROCESS_SIZE = 96;
const EVENT_SIZE = 48;
const NEWS_SIZE = 24;

/** How much of a title counts. The same as on Linux. */
const MAX_TITLE = 4096;

/** A process, with the kernel's numbers for everything. */
export interface KernelProcess {
  container: number;
  pid: number;
  parent: number;
  /** The first 15 letters of the program's name. */
  name: string;
  /** The letter that `ps` shows. */
  state: string;
  uid: number;
  threads: number;
  /** For example `pts/0`. */
  terminal: string | null;
  /** Milliseconds since 1970. This never changes, and differs for two processes with the same `pid`. */
  started: number;
  /** In nanoseconds. */
  cpuTime: number;
  /** In bytes. */
  memory: number;
  /** The kernel's number for its memory. */
  space: number;
  args: string[];
}

export type KernelEvent = { time: number; container: number; pid: number } & (
  | { type: 'fork'; parent: number }
  | { type: 'exec'; name: string; command: string }
  | { type: 'exit'; code: number }
);

/** All processes at one moment, and everything that has happened to them until then. */
export interface ProcessPicture {
  /** Milliseconds since 1970. */
  time: number;
  processes: KernelProcess[];
  events: KernelEvent[];
  /** How many events are missing, because there were too many. */
  missed: number;
}

const decoder = new TextDecoder();

export class ProcessList {
  readonly #kernel: Kernel;
  readonly #readMemory: Sources['readMemory'];

  constructor(kernel: Kernel, readMemory: Sources['readMemory']) {
    this.#kernel = kernel;
    this.#readMemory = readMemory;
  }

  /** The processes of one container. `maxArgs` is how many bytes of a command to read. */
  of(container: number, maxArgs = Infinity): KernelProcess[] {
    return this.#list(container, 0, maxArgs);
  }

  /** The process with this memory, by the kernel's number for that. */
  nameOf(container: number, memory: number): { pid: number; program: string } | undefined {
    const found = this.#list(container, 0, 0).find((process) => process.space === memory);
    return found && { pid: found.pid, program: found.name };
  }

  /** Those of all containers, and the events since the last call. */
  look(maxArgs = Infinity): ProcessPicture {
    return this.#kernel.with(NEWS_SIZE, (news) => {
      const processes = this.#list(0, news, maxArgs);
      const view = this.#kernel.view(news, NEWS_SIZE);
      return {
        time: Number(view.getBigInt64(0, true)) / 1e6,
        processes,
        events: this.#events(view.getUint32(8, true), view.getUint32(12, true)),
        missed: view.getUint32(16, true),
      };
    });
  }

  #list(container: number, news: number, maxArgs: number): KernelProcess[] {
    const { host } = this.#kernel;
    for (let limit = 64; ; ) {
      const found = this.#kernel.with(limit * PROCESS_SIZE, (address) => {
        const count = this.#kernel.check(host.processes(container, address, limit, news), 'The processes');
        if (count > limit) return count;
        return Array.from({ length: count }, (_, index) => this.#read(address + index * PROCESS_SIZE, maxArgs));
      });
      if (typeof found === 'object') return found;
      limit = found + 16; // There can be more by then.
    }
  }

  #read(address: number, maxArgs: number): KernelProcess {
    const view = this.#kernel.view(address, PROCESS_SIZE);
    const word = (offset: number) => view.getUint32(offset, true);
    const [container, pid, state, terminal] = [word(28), word(32), String.fromCharCode(word(48)), word(60)];
    return {
      container,
      pid,
      parent: word(36),
      name: this.#name(address + 72),
      state,
      uid: word(56),
      threads: word(52),
      terminal: terminal ? `pts/${terminal - 1}` : null,
      started: Number(view.getBigInt64(0, true)) / 1e6,
      cpuTime: Number(view.getBigInt64(8, true)),
      memory: Number(view.getBigUint64(16, true)),
      space: word(40),
      // One that has ended has no memory any more, and no arguments in it.
      args: state === 'Z' ? [] : splitArgs(this.#args(container, pid, word(40), word(88), word(64), word(68), maxArgs)),
    };
  }

  #name(address: number): string {
    const name = this.#kernel.bytes(address, 16).slice();
    const end = name.indexOf(0);
    return decoder.decode(end < 0 ? name : name.subarray(0, end));
  }

  /**
   * The arguments, or the title that a program has written over them, by Linux's rules: if the
   * last byte is not the zero that was there, it is a title, which can be longer than the
   * arguments were.
   */
  #args(container: number, pid: number, memory: number, from: number, size: number, textsSize: number, maxArgs: number): Uint8Array {
    const texts = from && size ? this.#readMemory(memory, from, Math.max(size, Math.min(textsSize, MAX_TITLE))) : undefined;
    if (!texts) return this.#firstArgs(container, pid).subarray(0, maxArgs);
    if (texts[size - 1] === 0) return texts.subarray(0, Math.min(size, maxArgs));
    const title = texts.subarray(0, Math.min(textsSize, MAX_TITLE));
    const end = title.indexOf(0);
    return end < 0 ? title : title.subarray(0, end);
  }

  /** What the program was started with, from the kernel. It is there before the program has begun. */
  #firstArgs(container: number, pid: number): Uint8Array {
    for (let limit = 1024; ; ) {
      const found = this.#kernel.with(limit, (address) => {
        const size = this.#kernel.host.arguments(container, pid, address, limit);
        // A negative size means that it has ended in the meantime.
        return size > limit ? size : this.#kernel.bytes(address, Math.max(size, 0)).slice();
      });
      if (typeof found === 'object') return found;
      limit = found;
    }
  }

  #events(address: number, size: number): KernelEvent[] {
    const events: KernelEvent[] = [];
    for (let at = address; at < address + size; ) {
      const view = this.#kernel.view(at, EVENT_SIZE);
      const base = { time: Number(view.getBigInt64(0, true)) / 1e6, container: view.getUint32(8, true), pid: view.getInt32(12, true) };
      const value = view.getInt32(20, true);
      const length = view.getUint32(24, true);
      const what = view.getUint32(16, true);
      if (what === 1) events.push({ ...base, type: 'fork', parent: value });
      else if (what === 3) events.push({ ...base, type: 'exit', code: exitCode(value) });
      else {
        const command = splitArgs(this.#kernel.bytes(at + EVENT_SIZE, length).slice()).join(' ');
        events.push({ ...base, type: 'exec', name: this.#name(at + 32), command });
      }
      at += EVENT_SIZE + ((length + 7) & ~7);
    }
    return events;
  }
}

/** Splits texts that end with a zero each. As in `ps`, empty ones at the end are not shown. */
function splitArgs(bytes: Uint8Array): string[] {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return end ? decoder.decode(bytes.subarray(0, end)).split('\0') : [];
}

/** Turns what `wait` returns into what a shell shows. */
export function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal ? 128 + signal : status >> 8;
}
