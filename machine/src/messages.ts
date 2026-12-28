// What the kernel thread and the workers that run programs say to each other.

import type { Copied, Rest } from './asleep.ts';
import type { Start } from './kernel.ts';
import type { JitCounts } from './jit.ts';
import type { TranslationNews, Wanted } from './translations.ts';

/** The first message to a worker. */
export interface SetUp {
  type: 'set-up';
  /** Where the files of the machine are. */
  base: string;
  /** The emulators are in the order of `EMULATORS`. If they were not built, there are none. */
  modules: { kernel: WebAssembly.Module; emulators: WebAssembly.Module[] };
  /** The kernel's memory. */
  memory: WebAssembly.Memory;
  /** When the machine started, for the monotonic clock. */
  started: number;
  /** How many threads run in the memory of each space. The last one cleans up. The rest of the list belongs to room.ts. */
  threads: Int32Array;
  options: WorkerOptions;
}

export interface WorkerOptions {
  /** Report every call. */
  strace: boolean;
  /** Report every translated module. */
  traceJit: boolean;
  /** Count what the emulator does. */
  stats: boolean;
  /** Report where programs break. */
  watchBroken: boolean;
  /** Compare memories with their copies. */
  checkMoments: boolean;
  /** No process that has slept gets its memory back. */
  losesSleepers: boolean;
  /** The emulator of a process breaks when its memory has to be so many bytes large. */
  breaksAt: number;
}

/** What a process can reach. */
export interface Memories {
  /** Its own memory. */
  memory: WebAssembly.Memory;
  /** What all processes of its container share: a memory, and translated code. See code.ts. */
  shared: WebAssembly.Memory;
  code: SharedArrayBuffer;
}

/** The memories come along when the worker sees the space for the first time. */
export interface SpaceMessage {
  space: number;
  memories?: Memories;
}

/** In what starts something: translated code that the worker does not know yet. */
interface WithNews {
  translations?: TranslationNews;
}

/** A copy of a memory. What is in none of the parts was zero. */
export interface MemoryImage {
  /** How large the memory was, in bytes. */
  size: number;
  /** The address and the length of each part. */
  parts: Uint32Array;
  /** The parts, one after the other. */
  contents: SharedArrayBuffer;
}

/** In the count of threads: a worker was stopped, and may still write to the memory. */
export const BROKEN = 1 << 16;

export type ToWorker =
  | SetUp
  /** Creates the instances for a space, so that a program can start there without delay. */
  | ({ type: 'prepare' } & SpaceMessage & WithNews)
  /** Runs a thread. */
  | ({
      type: 'start';
      start: Start;
      space: SpaceMessage;
      /** For a fork: where to copy from. */
      parent?: SpaceMessage;
      /** Its process has slept. This has to be in the memory before anything else happens. */
      rest?: Rest;
    } & WithNews)
  /** Copies what the process there needs to go on in another memory. No worker runs any of its threads. */
  | { type: 'copy'; space: SpaceMessage }
  /** Puts something else in the memory of a space, or nothing. */
  | {
      type: 'load';
      space: SpaceMessage;
      image: MemoryImage | null;
      /** There is something from before, which has to be cleared. */
      isUsed: boolean;
    };

export interface ThreadCounts {
  /** Milliseconds of CPU time, or 0 in a browser. */
  cpuTime: number;
  /** What the emulator counted. */
  interpreted: number;
  translated: number;
  lookups: number;
  jit: JitCounts;
}

export type FromWorker =
  /** The worker waits for the next message. Nothing of it is in the kernel any more. */
  | {
      type: 'ended';
      /** What the kernel said to do now: `FREE` or `HELD`. */
      then: number;
      /** The programs that ran, by the identities of their files. */
      programs: string[];
      /** How many bytes of the memory the last thread of a program found in use at the end. */
      used: number;
      /** Nobody can use the memory again, because it was not cleared. */
      isBroken: boolean;
      counts?: ThreadCounts;
    }
  /** A program has looked for code that nobody has translated. See translations.ts. */
  | {
      type: 'wanted';
      container: number;
      wanted: Wanted[];
      /** The program has ended. */
      isOver: boolean;
    }
  /** A module that the program has put in the library of its container. See `modules` in pool.ts. */
  | { type: 'added'; container: number; module: WebAssembly.Module }
  /** What the kernel asked for with `save_memory`. The thread that this worker runs goes on. */
  | {
      type: 'saved';
      /** The kernel's numbers for the container and for the memory. */
      container: number;
      memory: number;
      image?: MemoryImage;
      /** Why there is no image. */
      error?: string;
    }
  /**
   * The memory of its process cannot grow, because there is no room or the browser refuses more. The worker waits
   * until it is worth another attempt, see room.ts.
   */
  | { type: 'needs-memory'; /** How many bytes it needs. */ missing: number; /** The browser has refused it. If not, all programs together have what they may have. */ isRefused: boolean }
  /** It has waited in vain. The program wanted so many bytes more, and gets an error. */
  | { type: 'no-memory'; asked: number }
  /** There is not even room for a program to begin. It ends. */
  | { type: 'no-room' }
  /** Not even for the kernel's part in this worker. It has done nothing for its thread. */
  | { type: 'not-begun' }
  /** The answer to `copy`. */
  | { type: 'copied'; copied: Copied | null }
  /** The memory of a process that has slept is complete again. Its other threads can go on, too. */
  | { type: 'awake' }
  /** It cannot, so the process ends. */
  | { type: 'lost'; reason: string }
  /** The emulator broke, not the program, and the process ends. */
  | { type: 'faulty'; reason: string }
  /** The answer to `load`: how many bytes were in use before. If it is broken, nobody can use the memory again. */
  | { type: 'loaded'; used: number; isBroken: boolean }
  /** For --strace. See strace.ts. */
  | { type: 'trace'; event: unknown }
  /** Something that a developer should see. */
  | { type: 'log'; text: string }
  /** A program did something wrong. */
  | { type: 'broken'; text: string }
  /** The kernel broke. Nothing can go on. */
  | { type: 'panic'; text: string };
