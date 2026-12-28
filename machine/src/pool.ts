// The workers that run programs, and the memories of processes and containers.
//
// Starting a worker takes 4 ms in Chrome and 30 ms in Node, and creating the
// instances of the emulator a few more. So both are kept for the next program.
//
// A space is the memory of one process, together with the workers whose instances
// belong to it. After the program has ended, its worker clears the memory, and the
// space is idle. A new program gets the idle space that ran the same program
// before, if there is one: the code that was translated for it is still in place.
//
// Nothing of a container ever goes to another one: not its shared memory, not its
// translated code, and not its spaces. A hostile program can leave anything in them,
// because the list of what to clear comes from the program too.
//
// A process that has done nothing for a minute sleeps: its memory goes, and comes back when somebody wakes it, see
// asleep.ts. Its space stays, and counts as before, so that there is always room to wake everybody.

import { closeFiles, compareFiles, type Copied, type OpenFiles, readRest, type Rest, sizeOfRest } from './asleep.ts';
import { CodeLibrary } from './code.ts';
import {
  createProcessMemory,
  createSharedMemory,
  HELD,
  type Kernel,
  PAGE,
  sizeFor,
  type Start,
} from './kernel.ts';
import { failure } from './containers.ts';
import { countEmulated, countWasm, countWasted, type MemoryUse, Pages } from './count-memory.ts';
import { BROWSER_PATIENCE, BROWSER_TIDIES, COLLECT_EVERY, NO_MEMORY, patiently } from './patience.ts';
import { loadParts, saveParts } from './memory.ts';
import {
  BROKEN,
  type FromWorker,
  type MemoryImage,
  type SetUp,
  type SpaceMessage,
  type ThreadCounts,
  type ToWorker,
} from './messages.ts';
import { NotLoaded, type Platform, type WorkerHandle } from './platform.ts';
import type { Asking } from './refusals.ts';
import { createCounts, pagesFor, Room } from './room.ts';
import type { Programs } from './types.ts';
import type { KnownTranslations, TranslationNews } from './translations.ts';

export interface PoolOptions {
  /**
   * How many memories can exist at the same time: one for each process, and one for
   * each container that runs. Chrome allows about 125 in a page. The kernel needs two
   * of them, and other parts of the page can need some too.
   */
  maxMemories: number;
  /** How many idle spaces to have ready in each container, and how many to keep in all of them. */
  spareSpaces: number;
  maxIdleSpaces: number;
  /** How many workers without a space to have ready, and how many idle ones to keep at most. */
  spareWorkers: number;
  maxIdleWorkers: number;
  /** Idle memories may use this many bytes together. They cannot give any back. */
  maxIdleBytes: number;
  /**
   * They may be this large together, used or not. Chromium on Linux gives a page 16 GB of them, and then no program
   * can have more memory. One that had a Go or Node program stays at 1.5 GB, because it cannot shrink.
   */
  maxIdleSize: number;
  /** How large all memories may be together, in bytes. 0 if there is no limit. What the platform says, except for tests. */
  memoryLimit?: number;
  /**
   * After so many milliseconds, idle spaces and workers go. The machine code that the browser has made
   * goes with the last worker that has it, and after a build that is more than what is in the memories.
   */
  idleTime: number;
  /**
   * A process that was never busy for more than a moment for so many milliseconds sleeps as soon as it rests, see
   * asleep.ts. Many programs look around once a minute, and do nothing else for days.
   */
  sleepAfter: number;
  /** A library of translated code goes after so many milliseconds without anything new. */
  keepCode: number;
  /**
   * How long one that sleeps waits for a memory if the browser has none. Whatever it knew is lost otherwise, so this
   * is much longer than for a new one.
   */
  wakePatience: number;
  /** One that never sleeps for long needs more and more time without a wakeup, but never more than this. */
  longestRest: number;
  /** How often to look whether the browser keeps much RAM for the empty pages of a process, see count-memory.ts. */
  wasteInterval: number;
  /** For the translated code of each container. After that, new code is not shared any more. */
  maxCodeBytes: number;
  /**
   * A container that has more than this starts anew after `idleTime` without a new program, and three times that
   * long without new code. Only large builds make so much, and most of it is from their compilers.
   */
  maxIdleCodeBytes: number;
  /**
   * How many milliseconds a program waits for a memory if there is none. The browser frees
   * the memories of stopped workers a little later, and other programs end.
   */
  patience: number;
  /** The same if there should be room, but the browser gives none. It may still have those of the page before. */
  browserPatience: number;
  /** How long a container waits for room before it starts. Another one may be about to stop, and give its memories back. */
  roomPatience: number;
}

export const DEFAULT_OPTIONS: PoolOptions = {
  maxMemories: 112,
  spareSpaces: 2,
  maxIdleSpaces: 16,
  spareWorkers: 2,
  maxIdleWorkers: 16,
  maxIdleBytes: 512 << 20,
  maxIdleSize: 4 * 2 ** 30,
  idleTime: 20_000,
  sleepAfter: 60_000,
  keepCode: 300_000,
  wakePatience: 60_000,
  longestRest: 1_800_000,
  wasteInterval: 30_000,
  maxCodeBytes: 256 << 20,
  maxIdleCodeBytes: 64 << 20,
  patience: 2000,
  browserPatience: BROWSER_PATIENCE,
  roomPatience: 5000,
};

/** More than the kernel has threads. */
const MAX_SPACES = 640;

/** The check-in flags of two threads are 64 bytes apart. This is in 32-bit words. */
const FLAG_DISTANCE = 16;

/** How many programs a space remembers. */
const PROGRAMS_TO_REMEMBER = 6;

/**
 * After the end of a container, its workers still clear their memories. This is how
 * many milliseconds they have. A program can damage its emulator's data so that this
 * never ends.
 */
const TIME_TO_CLEAN = 5000;

/** The same for threads that rest, and have to leave their workers. They only have to wake up. */
const TIME_TO_LEAVE = 30_000;
/** The same when the page goes away, which nobody should have to wait for. */
const TIME_TO_LET_GO = 100;
/** How long the browser takes to end workers that are awake. Nothing says when it is done. */
const TIME_TO_END = 50;

/** So many bytes of translated code are not worth forgetting. */
const LITTLE_CODE = 1 << 20;

/** From then on, people want to know what a program waits for, in milliseconds. */
const SHORT_WAIT = 1000;

/** The size of a process's memory at first, in most cases. */
const FIRST_SIZE = sizeFor(0);
/** An idle memory that is larger than this is only for the programs that it has had. It would stay that large for others. */
const TOO_LARGE = 512 << 20;
/** So much of the limit is for the browser itself: its own memory for JavaScript, and the stacks of the workers. We have seen 2.1 GB. */
const FOR_BROWSER = 3 * 2 ** 30;
/** After a refusal, the limit is lower for at least so long. Another tab of the same address can have a part of it. */
const LOWER_FOR = 60_000;
/** After a refusal, the browser itself has nothing left either. So much of what there is now has to go away. */
const AIR = 2 ** 30;
/**
 * How much more than now all memories may take before the pool asks the browser again. How much it needs for itself is
 * different in each page and changes all the time: 2 GB in an empty one, more than 4 with an editor.
 */
const AHEAD = 2 ** 30;
/** If there is not so much, perhaps there is a part of it. */
const PARTS = [1, 1 / 4];
/** What the browser counts for each worker: a stack of 8 MB, and V8's own memory. */
const WORKER_SIZE = 10 << 20;
/** Nobody gets this. It goes back to the browser as soon as there is no more, so that the engine can go on. */
const RESERVE = 2 ** 29;
/** So much more has to be there. With more than 2 GB in all, V8 would collect garbage while it has the buffer. */
const BEYOND = 2 ** 29;
/**
 * After a refusal, nobody asks for so long. V8 collects garbage before it refuses anything: 10 ms on a quiet PC, and 400 on
 * a busy one with many objects. And when less than 64 MB are left beside the buffer of the question, the tab can end if
 * somebody else in the page needs memory in this moment. We have seen that once in some thousand questions. What programs
 * give back meanwhile is there for others without asking.
 */
const ASK_EVERY = 30_000;
/** With so much below the limit, there is room to collect garbage with a buffer. The browser itself needs up to 5 GB. */
const ROOMY = 6 * 2 ** 30;
/** After the browser has refused a memory, there are no spare ones for so long. */
const NO_SPARES = 10_000;
/** So long the browser needs at least until the memories of stopped workers are garbage. */
const TIME_TO_STOP = 50;

/** Longer than this is more than a moment. The threads keep their workers for 10 s of it, see parking.rs. */
const LONG_STRETCH = 15_000;
/** None of its threads has a worker for so long before a process sleeps. */
const SHORT_REST = 5_000;
/** A process that was woken after less than this gets twice the time before it sleeps again, up to `longestRest`. */
const SHORT_SLEEP = 20_000;

/** So many bytes of empty pages are worth a new memory. The process stands still for 0.1 to 0.3 s. */
const MUCH_WASTE = 64 << 20;
/** So nobody meets that more than once in this time. */
const NEXT_MOVE = 600_000;
/** So long, threads that come back are asked again to leave. Then the next attempt is after `wasteInterval`. */
const ATTEMPT = 10_000;
/**
 * How long a thread has waited when it gives its worker back because somebody has asked for that: for the sake of a
 * whole process, and for the sake of the worker alone. Between two keys that somebody types, or while a program waits
 * for its database, there is hardly ever half a second.
 */
const PAUSE = 500;
const LONG_PAUSE = 2000;

/** How many milliseconds to wait before asking for a memory again. */
const ATTEMPT_DELAY = 20;
/** Its shared memory, and its first program. */
const FOR_A_CONTAINER = 2;

/**
 * When the browser has to free the memories that were given up: as soon as they have so many bytes
 * together, or else after so many milliseconds. Meanwhile, nothing else happens on this thread.
 */
const MAX_GARBAGE = 256 << 20;
const GARBAGE_DELAY = 500;

/**
 * The same for a worker whose script did not arrive, and how long to go on with that. A terminal counts as started after
 * two seconds without a word, and from then on it cannot say any more why its program did not start.
 */
const RELOAD_DELAY = 200;
const RELOAD_PATIENCE = 1500;

/** In place of the kernel's number, while a worker clears what nobody needs any more. */
const NOBODY = -1;

/** The memory of a process, from a moment of the machine. */
export interface SavedProcess {
  /** The kernel's numbers for its container, and for the memory. */
  container: number;
  memory: number;
  image: MemoryImage;
}

/** What the processes of a container share, from a moment of the machine. */
export interface SavedShared {
  container: number;
  image: MemoryImage;
}

/** What the processes of a container share. */
interface Container {
  /** The kernel's number for it. */
  number: number;
  /**
   * - `idle`: nothing runs, and it needs no memories.
   * - `expected`: a program will probably start soon. It has spaces ready, unless
   *   somebody else needs the room.
   * - `running`: the kernel knows what is in the shared memory, so it has to stay.
   */
  state: 'idle' | 'expected' | 'running';
  /** Exists for as long as there are spaces, or the container is running. */
  shared: WebAssembly.Memory | undefined;
  /** The flags that were set before there was a shared memory. */
  flags: Set<number>;
  code: CodeLibrary;
  /**
   * The modules in the library, while the container runs. Nobody uses these. But the browser only recognizes the
   * bytes of a module, and has its machine code, for as long as somebody has it. A build starts one compiler
   * after the other, and for each of them, the browser would compile and optimize the same functions again.
   */
  modules: WebAssembly.Module[];
  /** When something new last came into the library. */
  grewSince: number;
  /** Files that are open while somebody compares a memory with them. */
  compared: OpenFiles;
  /** When a program in it last asked in vain for a memory of the browser. */
  waitedForBrowser?: number;
  /** Did it run programs for the emulator last? */
  isEmulated: boolean;
  /** When a program started. */
  since: number;
  /** Runs out when workers are still busy long after the end. */
  timer?: ReturnType<typeof setTimeout>;
}

interface Space {
  id: number;
  container: Container;
  /** Undefined while its process sleeps. */
  memory: WebAssembly.Memory | undefined;
  /** Has the size that the emulator needs. Programs in wasm get smaller ones, because
      nobody knows which parts they use, and all of it has to be cleared. */
  isLarge: boolean;
  /** The kernel's number for the memory, or 0 if the space is idle. */
  number: number;
  /** The workers whose instances belong to this memory. */
  workers: Set<Runner>;
  /** Those among them that run a thread now. */
  running: Set<Runner>;
  /** The programs that ran here, the last one first. */
  programs: string[];
  /**
   * Nobody can use the memory again. One of its workers was stopped by force and may still write there, the
   * program has damaged it, or it is not worth clearing.
   */
  isBroken: boolean;
  /** About how many bytes of RAM it uses. */
  used: number;
  /** When it became idle. */
  since: number;
  /** Since when none of the threads of its process has a worker. */
  restsSince: number | undefined;
  /** Since when one of them has a worker, or had one before the rest. */
  busySince: number;
  /** Since when it was never busy for long. */
  quietSince: number;
  /** How long that has to be before the process sleeps. */
  sleepAfter: number;
  /** What is left of a process that sleeps, or that wakes up right now, and since when. */
  rest: Rest | undefined;
  sleepsSince: number;
  /** The browser keeps much RAM for its empty pages. So it moves to a new memory as soon as none of its threads has a worker. */
  isWasteful: boolean;
  /** When the pool last looked for that. After a move, that is in the future. */
  examinedAt: number;
  /** What its process used when somebody counted, and when that was. */
  use: MemoryUse | undefined;
  countedAt: number;
  /** While a worker copies the memory, or puts it back: what to do as soon as that is over. */
  waiting: (() => void)[] | undefined;
}

/** How large a memory was when the pool gave it up. It counts until the browser frees it and no worker knows it. */
interface GivenUp {
  size: number;
  isCollected: boolean;
  holders: Set<Runner>;
}

/** A worker, and what the kernel thread knows about it. */
interface Runner {
  handle: WorkerHandle;
  space: Space | null;
  /** The kernel's address of the thread that it runs, or 0. */
  thread: number;
  /** What it was told to run last, in case that its script does not arrive. */
  task: Task | null;
  /** While it puts something in the memory of its space. */
  loading: PromiseWithResolvers<Copied | null | void> | null;
  /** The spaces whose memories it has received. It keeps them from being freed. */
  known: Set<Space>;
  /** Memories that were given up, and that this worker still keeps alive. */
  held: Set<GivenUp>;
  /** What it has heard of. */
  translations: KnownTranslations;
  /** Has a memory that has to be freed. Stop it as soon as it is idle. */
  isStale: boolean;
  since: number;
}

/** Something to run, how long it has waited for a place, and in which life of the pool. */
interface Task {
  start: Start;
  since: number;
  life: number;
}

export interface PoolCounts {
  containers: number;
  spaces: number;
  idleSpaces: number;
  /** Processes that sleep, and what is left of them in memory. */
  asleep: number;
  asleepBytes: number;
  /** How many times a process has fallen asleep since the machine started. */
  sleeps: number;
  /** What the browser needs for the memories of those that are awake, as far as somebody has counted. */
  awakeBytes: number;
  /** Memories of processes that exist, also those that the browser has not freed yet. */
  memories: number;
  workers: number;
  idleWorkers: number;
  /** How many were created since the machine started. */
  createdSpaces: number;
  createdWorkers: number;
  startedThreads: number;
  /** Translated code that the programs of a container have in common. */
  modules: number;
  moduleBytes: number;
  /** How many of them the browser has to keep. */
  heldModules: number;
}

export interface PoolEvents {
  onMessage(message: Exclude<FromWorker, { type: 'ended' | 'saved' | 'loaded' | 'added' | 'copied' | 'awake' | 'lost' | 'faulty' | 'needs-memory' | 'no-memory' | 'no-room' | 'not-begun' }>): void;
  /** There was no place for a program, so it ends before it has done anything. */
  onNotStarted?(start: Start, reason: string): void;
  /** A process that has slept cannot go on. */
  onLost?(start: Start, reason: string): void;
  /** The emulator of a process broke. */
  onFaulty?(start: Start, reason: string): void;
  /** Somebody waits for memory, or has waited in vain. */
  onNoRoom?(asking: Asking, isOver: boolean): void;
  onCounts?(counts: ThreadCounts): void;
  /** Translated code that a worker does not know yet, for the next thing that it does. */
  newsFor?(worker: KnownTranslations): TranslationNews | undefined;
  /** Does something while nobody saves the machine. */
  share?<T>(act: () => Promise<T>): T | Promise<T>;
  /** For tests: the memory of a new process. */
  onMemory?(memory: WebAssembly.Memory): void;
}

/** There is no room for another memory, but there may be soon. */
class NoRoom extends Error {}
/** There should be, but the browser gives none. */
class BrowserHasNone extends NoRoom {}

/** What people see then, alone or after "Cauldron cannot start this program". Each program takes one of the few memories that a page can have. */
const full = (programs: number) => `Cauldron is full: ${programs} programs run, and a browser has no room for more. Stop a container that you do not need`;

const sizeOf = ({ memory }: Space): number => memory?.buffer.byteLength ?? 0;
const sum = (spaces: Space[]): number => spaces.reduce((size, space) => size + sizeOf(space), 0);

/** When a process that rests has done so for long enough to sleep. */
const sleepsAt = ({ restsSince, quietSince, sleepAfter, isWasteful }: Space): number =>
  isWasteful ? restsSince! : Math.max(restsSince! + Math.min(SHORT_REST, sleepAfter), quietSince + sleepAfter);

/** Does nothing but wait, without any worker, and has a memory. */
const canSleep = (space: Space): boolean =>
  space.restsSince !== undefined && space.number > 0 && space.isLarge && !space.isBroken && !space.rest && !space.waiting;

/** Can the worker do something else? */
const isIdle = ({ thread, loading }: Runner): boolean => !thread && !loading;

export class Pool {
  readonly #platform: Platform;
  readonly #kernel: Kernel;
  readonly #setUp: Omit<SetUp, 'type' | 'threads'>;
  readonly #events: PoolEvents;
  readonly #options: PoolOptions;
  readonly #threads = createCounts(MAX_SPACES);
  readonly #room = new Room(this.#threads);
  /** In units of 64 KB. 0 if there is none. */
  readonly #limit: number;
  #limitTimer: NodeJS.Timeout | undefined;
  /** See RESERVE. */
  #reserve: ArrayBuffer | undefined;
  /** The browser had less than we asked for, the last time. */
  #isShort = false;
  /** When the browser said last that there is no more. */
  #emptyAt = -Infinity;
  /** Resolves when the browser has room again for those who have asked, see `makeRoom`. */
  #newRoom: Promise<void> | undefined;
  /** By the kernel's numbers for them. */
  readonly #containers = new Map<number, Container>();
  readonly #spaces = new Set<Space>();
  readonly #runners = new Set<Runner>();
  readonly #byThread = new Map<number, Runner>();
  readonly #byNumber = new Map<number, Space>();
  readonly #freeIds = Array.from({ length: MAX_SPACES }, (_, index) => MAX_SPACES - 1 - index);
  #tidyTimer: ReturnType<typeof setTimeout> | undefined;
  /** For what gets too old while nothing else happens. */
  #ageTimer: ReturnType<typeof setTimeout> | undefined;
  /** The bytes in memories that were given up, but may still exist. */
  #garbage = 0;
  #garbageTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the browser last had to collect garbage because somebody waits for a memory. */
  #collected = -Infinity;
  /** It has given none for a long time. */
  #isBrowserEmpty = false;
  readonly #wantRoom = new Map<string, string>();
  #refusedAt = -Infinity;
  #freedMemories = 0;
  readonly #registry = new FinalizationRegistry((givenUp: GivenUp) => {
    givenUp.isCollected = true;
    this.#releaseIfFree(givenUp);
  });
  readonly #givenUp = new WeakMap<WebAssembly.Memory, GivenUp>();
  /** How large all memories are that were given up, and that the browser has not freed yet. */
  #restSize = 0;
  /** What workers have copied, or why they could not. */
  #saved: (SavedProcess | Error)[] = [];
  /** Workers to stop as soon as all of that has arrived. A browser throws the messages of a stopped one away. */
  #toStop: Runner[] | null = null;
  /** Called when a worker has copied something, and when one does not run a thread any more. */
  #onSaved = () => {};
  #onEnded = () => {};
  /** Called when a process that has slept is complete again. */
  #onAwake = () => {};
  #sleeps = 0;
  /** Something copies the memory of a process right now. One after the other is enough. */
  #isPuttingToSleep = false;
  /** How often the machine was set back. What waits for a memory from before must not start. */
  #life = 0;
  #isClosed = false;
  #createdSpaces = 0;
  #createdWorkers = 0;
  #startedThreads = 0;
  /** Of containers that are gone. */
  #pastModules = { count: 0, bytes: 0 };

  constructor(
    platform: Platform,
    kernel: Kernel,
    setUp: Omit<SetUp, 'type' | 'threads'>,
    events: PoolEvents,
    options: Partial<PoolOptions> = {},
  ) {
    this.#platform = platform;
    this.#kernel = kernel;
    this.#setUp = setUp;
    this.#events = events;
    const limit = options.memoryLimit ?? platform.findMemoryLimit?.() ?? 0;
    this.#options = { ...DEFAULT_OPTIONS, ...(limit && { maxIdleSize: Math.min(DEFAULT_OPTIONS.maxIdleSize, limit / 4) }), ...options };
    this.#limit = limit && pagesFor(Math.max(limit - FOR_BROWSER, limit / 2));
    this.#room.allowed = this.#limit;
    if (platform.canHave && this.#limit) {
      // The limit was found with buffers that are much larger than this, so nobody has to ask again.
      this.#reserve = this.#takeReserve();
      this.#countSizes();
      this.#room.allowed = Math.min(this.#room.taken + pagesFor(AHEAD), this.#limit);
    }
    this.#tidy();
  }

  // --- Containers ---------------------------------------------------------------

  /** A program will probably start in this container soon. Gets everything ready for it. */
  expect(number: number): void {
    const container = this.#containerOf(number);
    if (container.state === 'idle') container.state = 'expected';
    container.since = performance.now();
    this.#prepareSpaces();
  }

  /** Nothing runs in a container any more, but it can start again. */
  release(number: number): void {
    const container = this.#containers.get(number);
    if (!container) return;
    container.state = 'idle';
    container.modules = [];
    // Nobody can remove it while one of its files is open.
    for (const space of this.#spacesOf(container)) this.#forgetRest(space);
    closeFiles(this.#kernel, container.compared.values());
    container.compared.clear();
    this.#freeIfIdle(container);
  }

  /** A container is gone. Its number can belong to another one from now on. */
  remove(number: number): void {
    const container = this.#containers.get(number);
    if (!container) return;
    this.release(number);
    this.#containers.delete(number);
    this.#giveUpCode(container);
  }

  /** Whoever has the library of a container still uses it, but nobody else gets it. */
  #giveUpCode(container: Container): void {
    const { code } = container;
    container.modules = [];
    this.#pastModules.count += code.count;
    this.#pastModules.bytes += code.bytes;
    this.#addGarbage(code.buffer.byteLength);
  }

  /** Sets or clears the check-in flag of a thread, for the kernel. */
  setFlag(number: number, slot: number, value: number): void {
    const { shared, flags } = this.#containerOf(number);
    if (shared) Atomics.store(new Int32Array(shared.buffer), slot * FLAG_DISTANCE, value);
    else if (value) flags.add(slot);
    else flags.delete(slot);
  }

  #containerOf(number: number): Container {
    let container = this.#containers.get(number);
    if (!container) {
      container = {
        number,
        shared: undefined,
        state: 'idle',
        flags: new Set(),
        code: this.#createLibrary(),
        modules: [],
        grewSince: performance.now(),
        compared: new Map(),
        isEmulated: this.#setUp.modules.emulators.length > 0,
        since: performance.now(),
      };
      this.#containers.set(number, container);
    }
    return container;
  }

  #createLibrary(): CodeLibrary {
    return new CodeLibrary({ maxBytes: this.#options.maxCodeBytes });
  }

  /**
   * When the library of a container goes: a large one soon if no program starts and nothing is new, and nearly all if
   * nothing is new for long. While a server makes new code, its next threads need what the others have made.
   */
  #endOfCode({ code, since, grewSince }: Container): number {
    const { maxIdleCodeBytes, idleTime, keepCode } = this.#options;
    if (code.buffer.byteLength > maxIdleCodeBytes) return Math.max(since + idleTime, grewSince + 3 * idleTime);
    return code.bytes > LITTLE_CODE ? grewSince + keepCode : Infinity;
  }

  #sharedOf(container: Container): WebAssembly.Memory {
    if (!container.shared) {
      container.shared = this.#createMemory(createSharedMemory);
      const words = new Int32Array(container.shared.buffer);
      for (const slot of container.flags) Atomics.store(words, slot * FLAG_DISTANCE, 1);
      container.flags.clear();
    }
    return container.shared;
  }

  #spacesOf(container: Container): Space[] {
    return [...this.#spaces].filter((space) => space.container === container);
  }

  /** Gives up the memories of a container where nothing runs. */
  #freeIfIdle(container: Container): void {
    clearTimeout(container.timer);
    if (container.state !== 'idle') return;
    const spaces = this.#spacesOf(container);
    if (!spaces.some(({ number }) => number)) {
      for (const space of spaces) this.#discard(space);
    } else {
      // Workers still clean up after the last programs.
      container.timer = setTimeout(() => this.#stopAll(container), TIME_TO_CLEAN);
    }
  }

  /** Gives up all memories of a container that has ended, no matter who is still busy there. */
  #stopAll(container: Container): void {
    if (container.state !== 'idle') return;
    for (const space of this.#spacesOf(container)) {
      for (const runner of space.running) this.#terminate(runner);
      this.#forgetNumber(space);
      this.#discard(space);
    }
  }

  // --- Threads --------------------------------------------------------------------

  /** Gives a thread a worker. */
  start(start: Start, since = performance.now(), life = this.#life): void {
    if (this.#isClosed || life !== this.#life) return;
    const container = this.#containerOf(start.container);
    const isNew = start.kind === 'program' || start.kind === 'fork';
    let space = isNew ? this.#findIdleSpace(container, start) : this.#byNumber.get(start.memory);
    if (space?.waiting) {
      space.waiting.push(() => this.start(start, performance.now(), life));
      return;
    }
    if (!isNew && space && this.#kernel.host.is_ending(start.thread, start.pass) !== 0) {
      // A parked or sleeping thread of an ending process needs neither a memory nor a worker to end.
      space.isBroken = true;
      this.#kernel.host.start_failed(start.thread, start.pass);
      this.#loseThread(space);
      return;
    }
    // It waits in the kernel until its memory is copied, so it still has one.
    const parent = start.kind === 'fork' ? this.#byNumber.get(start.parent) : undefined;
    try {
      if (!space && !isNew) throw new Error('A thread has no memory');
      if (!parent && start.kind === 'fork') throw new Error('The parent has no memory');
      space ??= this.#createSpace(container, start.machine !== 0);
      if (space.rest && space.isBroken) throw new Error('It is lost');
      space.memory ??= this.#createToWake();
    } catch (error) {
      if (space?.rest) return this.#waitToWake(space, start, error as Error, since);
      if (error instanceof NoRoom && this.#waitForRoom(error, container, since)) {
        setTimeout(() => this.start(start, since, life), ATTEMPT_DELAY);
        return;
      }
      if (error instanceof NoRoom) this.#tellNotBegun(start);
      this.#giveUp(start, error as Error);
      return;
    }
    container.state = 'running';
    container.isEmulated = start.machine !== 0;
    // A thread that goes on again needs nothing for another program.
    if (isNew) container.since = performance.now();
    space.number = start.memory;
    this.#byNumber.set(start.memory, space);
    const runner = this.#findRunner(space);
    runner.thread = start.thread;
    runner.task = { start, since, life };
    space.running.add(runner);
    if (isNew) Object.assign(space, { quietSince: performance.now(), examinedAt: performance.now(), isWasteful: false });
    if (isNew || space.restsSince !== undefined) space.busySince = performance.now();
    space.restsSince = undefined;
    // The others may still be about to leave.
    if (space.isWasteful && performance.now() - space.examinedAt < ATTEMPT) this.#askToLeave(runner, PAUSE);
    if (space.rest) space.waiting = [];
    this.#byThread.set(start.thread, runner);
    // Others were counted by the thread that started them, or by `resume`.
    if (isNew) Atomics.add(this.#threads, space.id, 1);
    this.#startedThreads++;
    if (isNew) this.#events.onMemory?.(space.memory!);
    this.#send(runner, {
      type: 'start',
      start,
      space: this.#introduce(runner, space),
      parent: parent && this.#introduce(runner, parent),
      rest: space.rest,
      translations: this.#events.newsFor?.(runner.translations),
    });
    this.#tidySoon();
  }

  /**
   * A new memory for a process that sleeps. It has counted as one all the time. It may also take a little of what the
   * browser should have, because it is lost without a memory.
   */
  #createToWake(): WebAssembly.Memory {
    this.#countSizes();
    this.#checkRoom(FIRST_SIZE - RESERVE);
    return this.#ask(() => this.#createProcessMemory(true));
  }

  /** There is no memory for a process that sleeps, or it was lost already. */
  #waitToWake(space: Space, start: Start, error: Error, since: number): void {
    const life = this.#life;
    // One that was killed needs none for its end.
    const isOver = space.isBroken || this.#kernel.host.is_ending(start.thread, start.pass) !== 0;
    if (!isOver && error instanceof NoRoom && this.#waitForRoom(error, space.container, since, this.#options.wakePatience)) {
      setTimeout(() => this.start(start, since, life), ATTEMPT_DELAY);
      return;
    }
    if (!isOver) this.#lose(start, error.message);
    // The other threads end as well, and need not wait for that.
    space.isBroken = true;
    this.#kernel.host.start_failed(start.thread, start.pass);
    this.#loseThread(space);
  }

  /** Tells people about a process that cannot go on. */
  #lose(start: Start, reason: string): void {
    this.#events.onMessage({ type: 'log', text: `[${start.container}:${start.pid}] A process that has slept cannot go on: ${reason}` });
    this.#events.onLost?.(start, reason);
  }

  /** The same for one whose emulator broke. */
  #tellFaulty(start: Start, reason: string): void {
    this.#events.onMessage({ type: 'log', text: `[${start.container}:${start.pid}] Cauldron broke while it ran this process: ${reason}` });
    this.#events.onFaulty?.(start, reason);
  }

  /** Whether a program that has waited since then should try again. `least` is how long it does so at least. */
  #waitForRoom(error: NoRoom, container: Container, since: number, least = 0): boolean {
    const now = performance.now();
    const { patience } = this.#options;
    if (!(error instanceof BrowserHasNone)) return now - since < patience;
    // Once it has given none for so long, not every program has to wait that long again.
    const usual = this.#isBrowserEmpty ? patience : Math.max(patience, this.#options.browserPatience);
    const isOver = now - since >= Math.max(usual, least);
    if (isOver) {
      this.#isBrowserEmpty = true;
      error.message = this.room().isLost ? NO_MEMORY : full(this.#countPrograms());
      return false;
    }
    if (now - since > SHORT_WAIT) container.waitedForBrowser = now;
    if (now - this.#collected > COLLECT_EVERY) {
      this.#collected = now;
      this.#giveUpIdle();
      this.#freeGarbage();
    }
    return true;
  }

  /** All idle memories go, and there are no new ones for a while. */
  #giveUpIdle(): void {
    this.#refusedAt = performance.now();
    for (const space of this.#idleSpaces()) this.#discard(space);
    for (const runner of this.#runners) if (runner.isStale) this.#askToLeave(runner, PAUSE);
  }

  /**
   * The browser does not let the memory of a program grow. Tells all workers that wait when that is worth another
   * attempt. Those who ask meanwhile get the same answer.
   */
  makeRoom(): Promise<void> {
    return (this.#newRoom ??= (async () => {
      this.#giveUpIdle();
      await new Promise((resolve) => setTimeout(resolve, TIME_TO_STOP));
      this.#freeGarbage();
      this.#newRoom = undefined;
      this.#room.hasMore();
    })());
  }

  /** Counts how large all memories are, with those of the workers themselves. Workers add what they take, but a program in wasm asks the browser itself. */
  #countSizes(): void {
    const shared = [...this.#containers.values()].map((container) => container.shared);
    const spaces = [...this.#spaces];
    this.#room.measure(() => {
      const growing = spaces.reduce((pages, { id }) => pages + this.#room.growthOf(id), 0);
      const sizes = [this.#setUp.memory, ...shared].map((memory) => memory?.buffer.byteLength ?? 0);
      return growing + pagesFor(sizes.reduce((a, b) => a + b) + sum(spaces) + this.#restSize + this.#runners.size * WORKER_SIZE);
    });
  }

  /** The browser has refused what should have been possible, so there is less room than we thought. */
  #lowerLimit(): void {
    if (!this.#limit) return;
    this.#countSizes();
    if (this.#platform.canHave) return this.#keepToThis();
    const { taken, allowed } = this.#room;
    this.#room.allowed = Math.max(Math.min(taken - pagesFor(AIR), allowed), Math.ceil(this.#limit / 4));
    clearTimeout(this.#limitTimer);
    this.#limitTimer = setTimeout(() => (this.#room.allowed = this.#limit), LOWER_FOR);
  }

  /**
   * Asks the browser whether there is as much more as somebody wants, and usually more than that. Only the pool asks, and
   * programs share what it has found, because all of them count in the same number. The buffer goes back at once.
   * Returns whether there is as much as `wanted`.
   */
  #askForRoom(wanted: number): boolean {
    const { canHave } = this.#platform;
    if (!this.#limit || !canHave || performance.now() - this.#emptyAt < ASK_EVERY) return false;
    this.#countSizes();
    const { taken } = this.#room;
    const rest = Math.max(this.#limit - taken, 0) * PAGE;
    const beyond = BEYOND + (this.#reserve ? 0 : RESERVE);
    const sizes = PARTS.map((part) => Math.min(Math.max(part * AHEAD, wanted), rest));
    const size = sizes.find((size, index) => size > 0 && size !== sizes[index - 1] && canHave(size + beyond));
    this.#isShort = size !== sizes[0];
    if (!size) {
      this.#keepToThis();
      return false;
    }
    this.#reserve ??= this.#takeReserve();
    // The question takes a moment, and programs grow meanwhile. The browser had room for that as well.
    const since = Math.min(this.#room.taken - taken, pagesFor(BEYOND));
    this.#room.allowed = Math.min(taken + since + pagesFor(size), this.#limit);
    return size >= wanted;
  }

  /** The browser has no more. Nobody loses what they have, but nobody gets more until something else goes. */
  #keepToThis(): void {
    this.#isShort = true;
    this.#reserve?.transfer(0);
    this.#reserve = undefined;
    this.#emptyAt = performance.now();
    this.#room.allowed = Math.min(this.#room.taken, this.#room.allowed);
  }

  #takeReserve(): ArrayBuffer | undefined {
    try {
      return new ArrayBuffer(RESERVE);
    } catch {
      return undefined;
    }
  }

  /** Whether the count has room for so much. What nobody waits for must not ask the browser for more. */
  #fits(size: number): boolean {
    return !this.#room.allowed || this.#room.taken + pagesFor(size) <= this.#room.allowed;
  }

  /** Is there no room for a memory that a program needs now? Only this asks the browser, and only if the count has none. */
  #isFull(size: number): boolean {
    if (this.#fits(size)) return false;
    // The count can have an attempt of somebody else in it at this moment, which comes to nothing. So the browser is right.
    return !this.#askForRoom(size) && !this.#fits(size);
  }

  /** A new process found no room. If nothing else runs in its container, that has not even started. */
  #tellNotBegun({ kind, container, memory, ...start }: Start): void {
    const isAlone = this.#spacesOf(this.#containerOf(container)).every(({ number }) => !number || number === memory);
    const parent = kind === 'fork' ? start.parent : 0;
    this.#events.onNoRoom?.({ container, what: isAlone ? 'start' : 'program', memory: parent, asked: 0 }, true);
  }

  /** The program of a worker waits for memory, or has waited in vain. */
  #tellNoRoom({ space }: Runner, asked: number, isOver: boolean): void {
    if (space) this.#events.onNoRoom?.({ container: space.container.number, what: 'program', memory: space.number, asked }, isOver);
  }

  /** How large the memories of a container are together, in bytes. */
  reservedOf(number: number): number {
    const container = this.#containers.get(number);
    return container ? sum(this.#spacesOf(container)) + (container.shared?.buffer.byteLength ?? 0) : 0;
  }

  /** Whether programs of a container have to wait because the browser gives no memory. */
  waitsForBrowser(number: number): boolean {
    const waited = this.#containers.get(number)?.waitedForBrowser;
    return waited !== undefined && performance.now() - waited < 10 * ATTEMPT_DELAY;
  }

  /** A thread of a process that sleeps or ends without a worker has ended. */
  #loseThread(space: Space): void {
    const left = (Atomics.sub(this.#threads, space.id, 1) & ~BROKEN) - 1;
    if (left > 0 || space.running.size) return;
    this.#forgetNumber(space);
    this.#discard(space);
    this.#freeIfIdle(space.container);
  }

  #giveUp(start: Start, { message }: Error): void {
    this.#events.onMessage({ type: 'log', text: `Cannot start another process: ${message}` });
    this.#events.onNotStarted?.(start, message);
    this.#kernel.host.start_failed(start.thread, start.pass);
  }

  /** The script of a worker did not arrive, so it has not touched anything. Gives another one what it had to do. */
  #replace(runner: Runner, error: NotLoaded): void {
    const { space, thread, task, loading } = runner;
    this.#terminate(runner);
    loading?.reject(error);
    // A spare one. Without a try after the other, `#tidy` has a new one ready when something happens.
    if (!space || !thread || !task) return;
    const { start, since, life } = task;
    const isNew = start.kind === 'program' || start.kind === 'fork';
    const goesOn = performance.now() - since < Math.min(RELOAD_PATIENCE, this.#options.patience);
    space.running.delete(runner);
    // The threads of a program that runs stay counted while they wait, so that nobody else gets its memory.
    if (isNew || !goesOn) {
      Atomics.sub(this.#threads, space.id, 1);
      this.#leave(space, runner);
    }
    this.#endWaiting(space);
    if (goesOn) setTimeout(() => this.start(start, since, life), RELOAD_DELAY);
    else this.#giveUp(start, error);
  }

  /** Stops the worker of a thread, whatever it does right now. */
  stop(thread: number): void {
    const runner = this.#byThread.get(thread);
    if (!runner) return;
    const space = runner.space!;
    // The worker can go on for a while, so nobody else can use the memory. A thread
    // that waits to start another program there has to know before it goes on.
    space.isBroken = true;
    Atomics.or(this.#threads, space.id, BROKEN);
    this.#terminate(runner);
    Atomics.sub(this.#threads, space.id, 1);
    Atomics.notify(this.#threads, space.id);
    this.#leave(space, runner);
    this.#endWaiting(space);
    this.#tidySoon();
  }

  // --- Sleeping, see asleep.ts --------------------------------------------------------

  /** The process that has rested for longest, if that is long enough. */
  #findTired(): Space | undefined {
    const now = performance.now();
    const tired = [...this.#spaces].filter((space) => canSleep(space) && now >= sleepsAt(space));
    return tired.sort((a, b) => a.restsSince! - b.restsSince!)[0];
  }

  async #putToSleep(space: Space): Promise<void> {
    const { restsSince, container, isWasteful } = space;
    space.isWasteful = false;
    const isAsleep = () =>
      space.restsSince === restsSince && this.#spaces.has(space) && container.state === 'running' && !this.#isClosed;
    const knowing = () => [...this.#runners].filter(({ known }) => known.has(space));
    // One that runs a thread of another process would keep the memory, for example that of its parent.
    const isKept = () => !knowing().every(isIdle);
    try {
      const rest = isKept() ? null : await this.#copyOut(space, isAsleep, isWasteful);
      if (!rest || !isAsleep() || isKept()) {
        if (rest) closeFiles(this.#kernel, rest.files.map(({ file }) => file));
        for (const runner of knowing()) if (runner.space !== space) this.#askToLeave(runner, LONG_PAUSE);
        if (isAsleep() && !isWasteful) this.#sleepLater(space);
        return;
      }
      for (const runner of knowing()) this.#terminate(runner);
      this.#sleeps++;
      this.#addGarbage(space.used);
      // Nobody can count while it sleeps, and nothing changes then.
      this.#measure(space);
      const sleepsSince = isWasteful ? -Infinity : performance.now();
      this.#dropMemory(space);
      Object.assign(space, { rest, sleepsSince, isWasteful: false });
      if (isWasteful) space.examinedAt = performance.now() + NEXT_MOVE;
    } finally {
      this.#endWaiting(space);
    }
  }

  /**
   * What is left of a process, or null if it goes on already. Usually, whoever wakes one of its threads ends this. If it
   * `holds` them, they wait until everything is over: it is only for a new memory, and the process often goes on soon.
   */
  async #copyOut(space: Space, isAsleep: () => boolean, holds: boolean): Promise<Rest | null> {
    const runner = this.#findRunner(space);
    runner.loading = Promise.withResolvers();
    const { promise } = runner.loading;
    space.waiting = [];
    this.#send(runner, { type: 'copy', space: this.#introduce(runner, space) });
    const copied = await promise.finally(() => holds || this.#endWaiting(space));
    if (!copied || !isAsleep()) return null;
    space.used = copied.used;
    // From the end on, they belong to the rest, or nobody has them open any more.
    const { number, compared } = space.container;
    return compareFiles(this.#kernel, number, space.memory!, copied, isAsleep, compared).finally(() => compared.clear());
  }

  /** The memory of a space is complete, or nobody can use it any more. */
  #endWaiting(space: Space): void {
    const waiting = space.waiting ?? [];
    space.waiting = undefined;
    for (const goOn of waiting) goOn();
  }

  /** The process has everything again. */
  #endSleep(space: Space): void {
    if (performance.now() - space.sleepsSince < SHORT_SLEEP) this.#sleepLater(space);
    else space.sleepAfter = this.#options.sleepAfter;
    this.#forgetRest(space);
    this.#endWaiting(space);
  }

  /** It was not worth it, so the next time is twice as far away. */
  #sleepLater(space: Space): void {
    space.sleepAfter = Math.min(2 * space.sleepAfter, this.#options.longestRest);
    space.quietSince = performance.now();
  }

  #forgetRest(space: Space): void {
    if (space.rest) closeFiles(this.#kernel, space.rest.files.map(({ file }) => file));
    space.rest = undefined;
    this.#onAwake();
  }

  /** Resolves when nobody sleeps any more. Something else has to wake all of them. */
  async allAwake(): Promise<void> {
    while ([...this.#spaces].some(({ rest }) => rest)) await new Promise<void>((resolve) => (this.#onAwake = resolve));
    this.#onAwake = () => {};
  }

  // --- Moments of the machine, see moments.ts -----------------------------------------

  /** The memories that the kernel had copied a moment ago, once all of them have arrived. */
  async takeSaved(count: number): Promise<SavedProcess[]> {
    this.#toStop = [];
    while (this.#saved.length < count) await new Promise<void>((resolve) => (this.#onSaved = resolve));
    for (const runner of this.#toStop) {
      runner.known.clear();
      runner.handle.terminate();
      this.#releaseHeld(runner);
    }
    this.#toStop = null;
    return this.#saved.splice(0).map((saved) => {
      if (saved instanceof Error) throw saved;
      return saved;
    });
  }

  /** Copies what the processes of each container share. */
  saveShared(): SavedShared[] {
    const running = [...this.#containers.values()].filter(({ state }) => state === 'running');
    return running.map(({ number, shared }) =>
      ({ container: number, image: saveParts(shared!, Uint32Array.of(0, shared!.buffer.byteLength)) }));
  }

  /** Resolves when no worker runs a thread any more. The kernel has told all of them to leave. */
  async leave(): Promise<void> {
    const count = () => [...this.#runners].filter(({ thread }) => thread).length;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${count()} threads do not leave their workers`)), TIME_TO_LEAVE);
      this.#onEnded = () => {
        if (count()) return;
        clearTimeout(timer);
        resolve();
      };
      this.#onEnded();
    });
    this.#onEnded = () => {};
  }

  /**
   * The page goes away. Ends all workers, and resolves when the browser has probably done that. If the page went
   * while they still end, the browser would sometimes keep their memories until its tab is closed.
   */
  async letGo(): Promise<void> {
    this.#isClosed = true;
    const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));
    // One that computes and never asks the kernel for anything does not leave.
    await Promise.race([this.leave().catch(() => {}), pause(TIME_TO_LET_GO)]);
    this.close();
    await pause(TIME_TO_END);
  }

  /** Gives up everything of a container at once. No worker may run a thread. */
  forget(number: number): void {
    const container = this.#containers.get(number);
    if (!container) return;
    container.state = 'idle';
    this.#stopAll(container);
    this.remove(number);
  }

  /** The first step of setting back: puts the memories of all processes in place. No worker may run a thread. */
  async load(processes: SavedProcess[], shared: SavedShared[]): Promise<void> {
    this.#life++;
    const before = new Map(this.#byNumber);
    this.#byNumber.clear();
    // The threads that have left their workers for this were still counted.
    for (const { id } of before.values()) this.#threads[id] = 0;
    // The same process as before probably has nearly the same memory.
    const places = processes.map((process) => {
      const space = before.get(process.memory);
      const isSame = space?.container === this.#containerOf(process.container) && !space.isBroken;
      if (isSame) before.delete(process.memory);
      return { process, space: isSame ? space : undefined };
    });
    for (const space of before.values()) {
      // Nobody can say what a program in wasm has used of a small one.
      if (space.isBroken || !space.isLarge) this.#discard(space);
      else void this.#fill(space, NOBODY, null, true);
    }
    await Promise.all(places.map(({ process, space }) => this.#loadProcess(process, space)));
    for (const { container } of shared) await patiently(() => this.#sharedOf(this.#containerOf(container)), () => this.#freeGarbage());
  }

  async #loadProcess({ container: number, memory, image }: SavedProcess, old: Space | undefined): Promise<void> {
    if (old && (await this.#fill(old, memory, image, true))) return;
    const container = this.#containerOf(number);
    const find = () => {
      const isRight = (space: Space) => space.container === container && space.isLarge;
      const space = this.#idleSpaces().find(isRight) ?? this.#createSpace(container, true);
      space.number = memory; // So that nobody else takes it.
      return space;
    };
    if (!(await this.#fill(await patiently(find, () => this.#freeGarbage()), memory, image, false))) {
      throw new Error('There is not enough memory to put a process back');
    }
  }

  /**
   * Has a worker replace what is in the memory of a space. If the program there has damaged
   * it, this returns false, and the space is gone.
   */
  async #fill(space: Space, number: number, image: MemoryImage | null, isUsed: boolean): Promise<boolean> {
    space.number = number;
    if (number !== NOBODY) this.#byNumber.set(number, space);
    await this.#load(space, image, isUsed);
    if (space.isBroken) {
      this.#forgetNumber(space);
      this.#discard(space);
    } else if (number === NOBODY) {
      space.number = 0;
      space.since = performance.now();
      this.#freeIfIdle(space.container);
    }
    return !space.isBroken;
  }

  async #load(space: Space, image: MemoryImage | null, isUsed: boolean): Promise<void> {
    for (const since = performance.now(); ; await new Promise((resolve) => setTimeout(resolve, RELOAD_DELAY))) {
      const runner = this.#findRunner(space);
      runner.loading = Promise.withResolvers();
      const { promise } = runner.loading;
      this.#send(runner, { type: 'load', space: this.#introduce(runner, space), image, isUsed });
      try {
        await promise;
        return;
      } catch (error) {
        if (performance.now() - since >= this.#options.patience) throw error;
      }
    }
  }

  /** The second step, together with the kernel's memory: what the processes of each container share. */
  loadShared(saved: SavedShared[]): void {
    const images = new Map(saved.map(({ container, image }) => [container, image]));
    for (const [number, container] of this.#containers) {
      container.flags.clear();
      const image = images.get(number);
      container.state = image ? 'running' : 'idle';
      if (image) {
        const { buffer } = this.#sharedOf(container);
        new Uint8Array(buffer).fill(0, image.size);
        loadParts(container.shared!, image);
      }
      this.#freeIfIdle(container);
    }
  }

  /** The last step, before any thread starts: how many threads use each memory, by the kernel's numbers. */
  setThreads(counts: Map<number, number>): void {
    for (const [number, space] of this.#byNumber) this.#threads[space.id] = counts.get(number) ?? 0;
  }

  /** Stops everything at once. */
  close(): void {
    this.#isClosed = true;
    clearTimeout(this.#tidyTimer);
    clearTimeout(this.#garbageTimer);
    clearTimeout(this.#ageTimer);
    clearTimeout(this.#limitTimer);
    for (const { timer } of this.#containers.values()) clearTimeout(timer);
    for (const { handle } of this.#runners) handle.terminate();
    for (const { handle } of this.#toStop ?? []) handle.terminate();
    this.#toStop = null;
    this.#runners.clear();
    this.#spaces.clear();
    this.#containers.clear();
    this.#byNumber.clear();
    this.#byThread.clear();
  }

  /** The memory of a process, by the kernel's number for it. */
  memoryOf(number: number): WebAssembly.Memory | undefined {
    return this.#byNumber.get(number)?.memory;
  }

  /** Reads something in there, also while the process sleeps. Undefined if it has no such place. */
  read(number: number, address: number, length: number): Uint8Array | undefined {
    const { memory, rest } = this.#byNumber.get(number) ?? {};
    if (address + length > (memory?.buffer.byteLength ?? rest?.size ?? 0)) return undefined;
    return rest ? readRest(rest, address, length) : new Uint8Array(memory!.buffer, address, length).slice();
  }

  // --- How much they use, see memory-counts.ts ----------------------------------------------

  measure(process: number): MemoryUse | undefined {
    const space = this.#byNumber.get(process);
    // While a worker puts the memory back, a part of it is missing.
    if (space?.memory && !space.waiting) this.#measure(space);
    return space?.use;
  }

  #measure(space: Space): void {
    const { container, isLarge } = space;
    space.use = isLarge ? countEmulated(space.memory!, container.shared) : countWasm(space.memory!);
    space.countedAt = performance.now();
  }

  /** When to look at a process that is awake. */
  #examinesAt({ isLarge, number, memory, waiting, sleepAfter, examinedAt }: Space): number {
    return isLarge && number && memory && !waiting && sleepAfter < Infinity ? examinedAt + this.#options.wasteInterval : Infinity;
  }

  /** Programs that collect garbage give many pages back. If they never rest, nobody else frees these. */
  #lookForWaste(space: Space): void {
    space.examinedAt = performance.now();
    space.isWasteful = countWasted(space.memory!) >= MUCH_WASTE;
    if (!space.isWasteful) return;
    for (const runner of space.running) this.#askToLeave(runner, PAUSE);
  }

  outdated(age: number): number[] {
    const before = performance.now() - age;
    const isOutdated = ({ use, countedAt, restsSince, memory, waiting }: Space) =>
      memory && !waiting && (!use || (countedAt < before && countedAt < (restsSince ?? Infinity)));
    const outdated = [...this.#byNumber].filter(([, space]) => isOutdated(space));
    return outdated.sort(([, a], [, b]) => a.countedAt - b.countedAt).map(([number]) => number);
  }

  containerOf(process: number): number | undefined {
    return this.#byNumber.get(process)?.container.number;
  }

  /** All processes for a fresh machine count, or changed processes of a single container. */
  processesOf(container?: number): number[] {
    if (container === undefined) return [...this.#byNumber.keys()];
    const list: number[] = [];
    for (const [number, space] of this.#byNumber) {
      if (space.container.number === container && space.memory && !space.waiting && (!space.use || space.countedAt < (space.restsSince ?? Infinity))) {
        list.push(number);
      }
    }
    return list;
  }

  measureShared(container: number, ranges: Uint32Array): number {
    const shared = this.#containers.get(container)?.shared;
    if (!shared) return 0;
    const pages = new Pages(shared);
    let used = 0;
    for (let at = 0; at < ranges.length; at += 2) used += pages.sizeOf(ranges[at], ranges[at] + ranges[at + 1]);
    return used;
  }

  count(): PoolCounts {
    const libraries = [this.#pastModules, ...[...this.#containers.values()].map(({ code }) => code)];
    return {
      containers: this.#containers.size,
      spaces: this.#spaces.size,
      idleSpaces: this.#idleSpaces().length,
      asleep: [...this.#spaces].filter(({ rest }) => rest).length,
      sleeps: this.#sleeps,
      awakeBytes: [...this.#spaces].reduce((sum, { rest, use }) => sum + (rest ? 0 : (use?.own ?? 0)), 0),
      asleepBytes: [...this.#spaces].reduce((sum, { rest }) => sum + (rest ? sizeOfRest(rest) : 0), 0),
      memories: this.#createdSpaces - this.#freedMemories,
      workers: this.#runners.size,
      idleWorkers: [...this.#runners].filter(isIdle).length,
      createdSpaces: this.#createdSpaces,
      createdWorkers: this.#createdWorkers,
      startedThreads: this.#startedThreads,
      modules: libraries.reduce((sum, { count }) => sum + count, 0),
      moduleBytes: libraries.reduce((sum, { bytes }) => sum + bytes, 0),
      heldModules: this.#containers.values().reduce((sum, { modules }) => sum + modules.length, 0),
    };
  }

  // --- Choosing -----------------------------------------------------------------

  #idleSpaces(): Space[] {
    return [...this.#spaces].filter(({ number }) => !number);
  }

  /** The idle space that ran this program last, or else the one that ran anything last. */
  #findIdleSpace(container: Container, { machine, identity }: Start): Space | undefined {
    let best: Space | undefined;
    let bestScore = -1;
    for (const space of this.#spaces) {
      if (space.number || space.container !== container || space.isLarge !== (machine !== 0)) continue;
      const place = space.programs.indexOf(identity);
      if (place < 0 && sizeOf(space) > TOO_LARGE) continue;
      // A space without any program is better than one with others: it can become
      // the right one for this program, and the others stay as they are.
      const score = place >= 0 ? 2 + 1 / (1 + place) : space.programs.length ? 0 : 1;
      if (score > bestScore || (score === bestScore && space.since > best!.since)) {
        best = space;
        bestScore = score;
      }
    }
    return best;
  }

  /** An idle worker for a space. The best one has its instances already. */
  #findRunner(space: Space): Runner {
    for (const runner of space.workers) if (isIdle(runner)) return runner;
    const runner = this.#blankRunners()[0] ?? this.#createRunner();
    runner.space = space;
    space.workers.add(runner);
    return runner;
  }

  /** Workers that have never seen a memory. */
  #blankRunners(): Runner[] {
    return [...this.#runners].filter(({ space }) => !space);
  }

  /** What a message has to say about a space. The memories only go along once. */
  #introduce(runner: Runner, space: Space): SpaceMessage {
    if (runner.known.has(space)) return { space: space.id };
    runner.known.add(space);
    const { memory, container } = space;
    return { space: space.id, memories: { memory: memory!, shared: container.shared!, code: container.code.buffer } };
  }

  // --- Creating and freeing -----------------------------------------------------------

  /** How many memories there are: of spaces, and of containers. */
  #countMemories(): number {
    let count = this.#spaces.size;
    for (const { shared } of this.#containers.values()) if (shared) count++;
    return count;
  }

  #countPrograms(): number {
    return this.#spaces.size - this.#idleSpaces().length;
  }

  /** A container has a memory of its own, too. So it counts like one more program. What is idle makes room. */
  room(): Programs {
    this.#countSizes();
    const { taken, allowed } = this.#room;
    const running = this.#countMemories() - this.#idleSpaces().length;
    const most = this.#options.maxMemories;
    // With many memories, or large ones, the page is only full. Otherwise the tab has lost some of its room.
    const isLost = this.#isBrowserEmpty && running <= most / 2 && this.#fits(FIRST_SIZE);
    return { running, most, reserved: taken * PAGE, ...(allowed && { limit: this.#mostOf(allowed) * PAGE }), ...(isLost && { isLost }) };
  }

  /** What people see as the limit: the most that there can be, or what there is if the browser has no more. */
  #mostOf(allowed: number): number {
    return this.#platform.canHave && !this.#isShort ? this.#limit : allowed;
  }

  /** For a container that is about to start. Without room, its first program would end at once, with a code that says nothing. */
  async roomForContainer(id: string): Promise<void> {
    const end = performance.now() + this.#options.roomPatience;
    try {
      for (;;) {
        const isLost = this.room().isLost && !this.#hasMore();
        const { running, most } = this.room();
        // Idle memories go if a new one needs their room.
        const isFull = running + FOR_A_CONTAINER > most || this.#isFull(FIRST_SIZE - sum(this.#idleSpaces()));
        if (!isLost && !isFull) return;
        if (performance.now() >= end) throw failure('failed', `${isLost ? `T${NO_MEMORY.slice(1)}` : full(this.#countPrograms())}.`);
        this.#wantRoom.set(id, isLost ? BROWSER_TIDIES : 'Cauldron is full, and waits for another container to stop');
        // To ask the browser costs a few milliseconds, because it collects garbage.
        await new Promise((resolve) => setTimeout(resolve, isLost ? COLLECT_EVERY : ATTEMPT_DELAY));
      }
    } finally {
      this.#wantRoom.delete(id);
    }
  }

  /** The containers that wait for room before they start, and what each of them waits for. */
  get wantRoom(): ReadonlyMap<string, string> {
    return this.#wantRoom;
  }

  #createMemory(create: () => WebAssembly.Memory, size = 0): WebAssembly.Memory {
    this.#countSizes();
    if (this.#countMemories() >= this.#options.maxMemories) {
      // An idle space is in the way: of the other kind, or in another container.
      const idle = this.#idleSpaces().sort((a, b) => a.since - b.since)[0];
      if (!idle) {
        throw new NoRoom(full(this.#countPrograms()));
      }
      this.#discard(idle);
    }
    this.#checkRoom(size);
    return this.#ask(create);
  }

  #checkRoom(size: number): void {
    if (this.#isFull(size)) throw new BrowserHasNone('all memories together are as large as they may be');
  }

  /** Whether the browser gives memories again. The one that it gives to answer this goes at once. */
  #hasMore(): boolean {
    try {
      this.#ask(() => createProcessMemory(true));
      return true;
    } catch {
      return false;
    } finally {
      this.#freeGarbage();
    }
  }

  /** Asks the browser for a memory. */
  #ask(create: () => WebAssembly.Memory): WebAssembly.Memory {
    try {
      const memory = create();
      this.#isBrowserEmpty = false;
      return memory;
    } catch (error) {
      throw new BrowserHasNone(`the browser gives no more memories than ${this.#countMemories()} (${(error as Error).message})`);
    }
  }

  #createProcessMemory(isLarge: boolean): WebAssembly.Memory {
    const memory = createProcessMemory(isLarge);
    const givenUp: GivenUp = { size: 0, isCollected: false, holders: new Set() };
    this.#givenUp.set(memory, givenUp);
    this.#registry.register(memory, givenUp);
    this.#createdSpaces++;
    return memory;
  }

  #createSpace(container: Container, isLarge: boolean): Space {
    this.#sharedOf(container);
    const memory = this.#createMemory(() => this.#createProcessMemory(isLarge), isLarge ? FIRST_SIZE : 0);
    const id = this.#freeIds.pop()!;
    this.#room.isNew(id);
    this.#threads[id] = 0;
    const space: Space = {
      id,
      container,
      memory,
      isLarge,
      number: 0,
      workers: new Set(),
      running: new Set(),
      programs: [],
      isBroken: false,
      used: 0,
      since: performance.now(),
      restsSince: undefined,
      busySince: 0,
      quietSince: 0,
      sleepAfter: this.#options.sleepAfter,
      rest: undefined,
      sleepsSince: 0,
      isWasteful: false,
      examinedAt: performance.now(),
      use: undefined,
      countedAt: 0,
      waiting: undefined,
    };
    this.#spaces.add(space);
    this.#countSizes();
    return space;
  }

  #createRunner(): Runner {
    const { base } = this.#setUp;
    const handle = this.#platform.startWorker('program-worker', { base, name: 'program' });
    const runner: Runner = {
      handle,
      space: null,
      thread: 0,
      task: null,
      loading: null,
      known: new Set(),
      held: new Set(),
      translations: { version: 0, translations: new Set() },
      isStale: false,
      since: performance.now(),
    };
    handle.listen((message) => this.#answer(runner, message));
    handle.onError((error) => {
      if (!this.#runners.has(runner)) return;
      if (error instanceof NotLoaded) this.#replace(runner, error);
      else this.#events.onMessage({ type: 'panic', text: error.stack ?? error.message });
    });
    this.#runners.add(runner);
    this.#createdWorkers++;
    this.#send(runner, { type: 'set-up', ...this.#setUp, threads: this.#threads });
    return runner;
  }

  #send(runner: Runner, message: ToWorker): void {
    runner.handle.post(message);
  }

  #terminate(runner: Runner): void {
    this.#runners.delete(runner);
    this.#forgetThread(runner);
    runner.space?.workers.delete(runner);
    runner.space = null;
    if (this.#toStop) {
      this.#toStop.push(runner);
      return;
    }
    // It takes a while until the worker is gone, and this would keep its memories until then.
    runner.known.clear();
    runner.handle.terminate();
    this.#releaseHeld(runner);
  }

  /** Stops holding any given-up memories once their worker has been terminated. */
  #releaseHeld(runner: Runner): void {
    for (const givenUp of runner.held) {
      givenUp.holders.delete(runner);
      this.#releaseIfFree(givenUp);
    }
    runner.held.clear();
  }

  // The kernel hears that a thread or a process has ended before its worker is done, and gives their
  // numbers to others at once. So these two only forget what still belongs to their own.

  /** A worker does not run its thread any more. */
  #forgetThread(runner: Runner): void {
    if (this.#byThread.get(runner.thread) === runner) this.#byThread.delete(runner.thread);
    runner.thread = 0;
  }

  /** Nobody uses the memory of a process any more. */
  #forgetNumber(space: Space): void {
    if (this.#byNumber.get(space.number) === space) this.#byNumber.delete(space.number);
    space.number = 0;
  }

  /** Gives a space up, together with everything that keeps its memory from being freed. */
  #discard(space: Space): void {
    this.#addGarbage(space.used);
    this.#tidySoon();
    this.#spaces.delete(space);
    this.#forgetRest(space);
    this.#dropMemory(space);
    this.#freeIds.unshift(space.id); // Not again soon, in case that a worker still runs.
    for (const runner of [...this.#runners]) {
      if (!runner.known.has(space)) continue;
      if (isIdle(runner)) this.#terminate(runner);
      else {
        runner.isStale = true;
        this.#askToLeave(runner, LONG_PAUSE);
      }
    }
    const { container } = space;
    if (container.state !== 'running' && !this.#spacesOf(container).length) container.shared = undefined;
  }

  /**
   * The worker keeps a memory that nobody needs, for example of the parent whose memory it has copied for
   * `fork`. Its thread gets another worker after its next wait that is longer than `pause`.
   */
  #askToLeave({ thread, task }: Runner, pause: number): void {
    if (thread) this.#kernel.host.ask_to_leave(thread, task!.start.pass, pause);
  }

  /** The memory of a space counts until the browser has freed it and no worker knows it any more. */
  #dropMemory(space: Space): void {
    const size = sizeOf(space);
    if (!space.memory) return;
    const givenUp = this.#givenUp.get(space.memory)!;
    givenUp.size = size;
    for (const runner of [...this.#runners, ...(this.#toStop ?? [])]) {
      if (!runner.known.has(space)) continue;
      givenUp.holders.add(runner);
      runner.held.add(givenUp);
    }
    this.#restSize += size;
    space.memory = undefined;
  }

  /** Stops counting a given-up memory once the browser has freed it here and no worker knows it any more. */
  #releaseIfFree(givenUp: GivenUp): void {
    if (!givenUp.isCollected || givenUp.holders.size > 0) return;
    this.#freedMemories++;
    this.#restSize -= givenUp.size;
    givenUp.size = 0;
    this.#countSizes();
  }

  #addGarbage(bytes: number): void {
    this.#garbage += bytes;
    this.#garbageTimer ??= setTimeout(() => this.#freeGarbage(), GARBAGE_DELAY);
  }

  // --- News from the workers ----------------------------------------------------------

  #answer(runner: Runner, message: FromWorker): void {
    if (message.type === 'saved') {
      const { container, memory, image, error } = message;
      this.#saved.push(image ? { container, memory, image } : new Error(`Cannot save the memory of a process: ${error}`));
      return this.#onSaved();
    }
    // A message can still arrive from a worker that was stopped.
    if (!this.#runners.has(runner)) return;
    if (message.type === 'ended') this.#endThread(runner, message);
    else if (message.type === 'loaded') this.#endLoading(runner, message);
    else if (message.type === 'needs-memory') {
      this.#countSizes();
      if (message.isRefused) this.#lowerLimit();
      else if (!this.#isFull(message.missing)) return this.#room.hasMore();
      this.#room.hasNone();
      this.#tellNoRoom(runner, 0, false);
      void this.makeRoom();
    }
    else if (message.type === 'copied') this.#endCopy(runner, message.copied);
    else if (message.type === 'awake') this.#endSleep(runner.space!);
    else if (message.type === 'lost') this.#lose(runner.task!.start, message.reason);
    else if (message.type === 'faulty') this.#tellFaulty(runner.task!.start, message.reason);
    else if (message.type === 'no-memory') this.#tellNoRoom(runner, message.asked, true);
    else if (message.type === 'not-begun') this.#replace(runner, new NotLoaded(full(this.#countPrograms())));
    else if (message.type === 'no-room') {
      if (!runner.task) return;
      this.#tellNotBegun(runner.task.start);
      this.#events.onNotStarted?.(runner.task.start, full(this.#countPrograms()));
    }
    // The container can be gone by now, and its number can belong to another one.
    else if ('container' in message && this.#containers.get(message.container) !== runner.space?.container) return;
    else if (message.type === 'added') this.#addModule(this.#containers.get(message.container)!, message.module);
    else this.#events.onMessage(message);
  }

  #endLoading(runner: Runner, { used, isBroken }: Extract<FromWorker, { type: 'loaded' }>): void {
    const { loading, space } = runner;
    runner.loading = null;
    runner.since = performance.now();
    space!.used = Math.max(space!.used, used);
    space!.isBroken ||= isBroken;
    if (runner.isStale) this.#terminate(runner);
    loading?.resolve();
  }

  #addModule(container: Container, module: WebAssembly.Module): void {
    container.modules.push(module);
    container.grewSince = performance.now();
  }

  #endCopy(runner: Runner, copied: Copied | null): void {
    const { loading } = runner;
    runner.loading = null;
    runner.since = performance.now();
    if (runner.isStale) this.#terminate(runner);
    loading?.resolve(copied);
  }

  #endThread(
    runner: Runner,
    { then, programs, used, isBroken, counts }: Extract<FromWorker, { type: 'ended' }>,
  ): void {
    const space = runner.space!;
    this.#forgetThread(runner);
    runner.since = performance.now();
    for (const program of programs) {
      const others = space.programs.filter((other) => other !== program);
      space.programs = [program, ...others].slice(0, PROGRAMS_TO_REMEMBER);
    }
    if (counts) this.#events.onCounts?.(counts);
    // A program of the emulator can reserve far more addresses than it uses. Go takes 1 GB.
    const size = space.isLarge ? used : space.memory!.buffer.byteLength;
    space.used = Math.max(space.used, size);
    space.isBroken ||= isBroken;
    // The memory of a thread that was held still has everything in it.
    if (then !== HELD) this.#leave(space, runner);
    else space.running.delete(runner);
    // It did not get everything back. The others only start to end.
    if (isBroken && space.rest) this.#endWaiting(space);
    // Its other threads have given their workers back before.
    if (space.number && !space.running.size) {
      space.restsSince = performance.now();
      if (space.restsSince - space.busySince > LONG_STRETCH) space.quietSince = space.restsSince;
    }
    if (runner.isStale) this.#terminate(runner);
    this.#onEnded();
    this.#tidySoon();
  }

  /** A worker does not use a space any more. After the last one, the space is idle. */
  #leave(space: Space, runner: Runner): void {
    space.running.delete(runner);
    // There can also be threads that have no worker yet.
    if (space.running.size || Atomics.load(this.#threads, space.id) & ~BROKEN) return;
    this.#forgetNumber(space);
    Object.assign(space, { since: performance.now(), restsSince: undefined, sleepAfter: this.#options.sleepAfter });
    if (space.isBroken) this.#discard(space);
    this.#freeIfIdle(space.container);
  }

  // --- Tidying up, while nothing else happens ---------------------------------------------

  #tidySoon(): void {
    this.#tidyTimer ??= setTimeout(() => this.#tidy(), 20);
  }

  /** Has enough spaces and workers ready, and gives up those that nobody needs. */
  #tidy(): void {
    this.#tidyTimer = undefined;
    if (this.#isClosed) return;
    this.#countSizes();
    const { maxIdleSpaces, maxIdleBytes, maxIdleSize, idleTime, spareWorkers, maxIdleWorkers } = this.#options;
    const isOld = ({ since }: { since: number }) => performance.now() - since >= idleTime;
    let bytes = 0;
    let size = 0;
    this.#idleSpaces().sort((a, b) => b.since - a.since).forEach((space, index) => {
      bytes += space.used;
      const isTooLarge = size + sizeOf(space) > maxIdleSize;
      if (index >= maxIdleSpaces || bytes > maxIdleBytes || isTooLarge || isOld(space)) this.#discard(space);
      else size += sizeOf(space);
    });
    for (const container of [...this.#containers.values()].filter((it) => performance.now() >= this.#endOfCode(it))) {
      this.#giveUpCode(container);
      container.code = this.#createLibrary();
    }
    if (this.#garbage > MAX_GARBAGE) this.#freeGarbage();
    this.#prepareSpaces();
    for (let count = this.#blankRunners().length; count < spareWorkers; count++) this.#createRunner();
    const extra = [...this.#runners]
      .filter((runner) => isIdle(runner) && (!runner.space || runner.space.number !== 0 || runner.space.workers.size > 1))
      .sort((a, b) => b.since - a.since);
    extra.forEach((runner, index) => {
      if (index >= maxIdleWorkers || (runner.space && isOld(runner))) this.#terminate(runner);
    });
    for (const space of this.#spaces) if (performance.now() >= this.#examinesAt(space)) this.#lookForWaste(space);
    if (!this.#isPuttingToSleep && this.#findTired()) void this.#letTiredSleep();
    this.#watchAge();
  }

  /** One after the other. */
  async #letTiredSleep(): Promise<void> {
    this.#isPuttingToSleep = true;
    const { share = (act) => act() } = this.#events;
    for (let space; (space = this.#findTired()) && !this.#isClosed; ) {
      try {
        await share(() => this.#putToSleep(space!));
      } catch (error) {
        this.#events.onMessage({ type: 'log', text: `A process cannot sleep: ${(error as Error).message}` });
        space.sleepAfter = Infinity;
      }
    }
    this.#isPuttingToSleep = false;
    this.#tidySoon();
  }

  /** Tidies up again when the next idle space, worker or library is too old. */
  #watchAge(): void {
    clearTimeout(this.#ageTimer);
    const workers = [...this.#runners].filter((runner) => isIdle(runner) && runner.space?.number);
    const idle = [...this.#idleSpaces(), ...workers].map(({ since }) => since + this.#options.idleTime);
    const code = [...this.#containers.values()].map((container) => this.#endOfCode(container));
    const tired = this.#isPuttingToSleep ? [] : [...this.#spaces].filter(canSleep).map(sleepsAt);
    const next = Math.min(...idle, ...tired, ...code, ...[...this.#spaces].map((space) => this.#examinesAt(space)));
    if (next < Infinity) this.#ageTimer = setTimeout(() => this.#tidySoon(), Math.max(next - performance.now(), 0) + 1);
  }

  #freeGarbage(): void {
    clearTimeout(this.#garbageTimer);
    this.#garbageTimer = undefined;
    this.#garbage = 0;
    this.#platform.freeMemories(this.#limit > 0 && this.#limit - this.#room.taken < pagesFor(ROOMY));
  }

  /** Gets a few spaces ready in the containers that were used last. Where nothing has started for a while, nobody needs them. */
  #prepareSpaces(): void {
    const { spareSpaces, maxMemories, maxIdleSpaces, maxIdleSize, idleTime } = this.#options;
    if (performance.now() - this.#refusedAt < NO_SPARES) return;
    const isRecent = ({ since }: Container) => performance.now() - since < idleTime;
    const containers = [...this.#containers.values()].filter((container) => container.state !== 'idle' && isRecent(container));
    const count = this.#idleSpaces().length;
    let made = 0;
    for (const [index, container] of containers.sort((a, b) => b.since - a.since).entries()) {
      // Programs that run now give their spaces back soon, and `#tidy` would discard as many of others. Those would
      // get new ones here, and so on, for each program of a loop. So only the container that was used last may fill
      // all the room.
      const share = index === 0 ? 1 : 1 / 2;
      const most = share * maxIdleSpaces;
      const isFull = () => container.isEmulated && (sum(this.#idleSpaces()) + FIRST_SIZE > share * maxIdleSize || !this.#fits(2 * FIRST_SIZE));
      const idle = this.#spacesOf(container).filter(({ number, isLarge }) => !number && isLarge === container.isEmulated);
      for (let spare = idle.length; spare < spareSpaces; spare++) {
        // Not in place of others. The container itself may need a shared memory too.
        if (count + made++ >= most || isFull() || this.#countMemories() + 2 > maxMemories) return;
        try {
          const space = this.#createSpace(container, container.isEmulated);
          const runner = this.#findRunner(space);
          this.#send(runner, {
            type: 'prepare',
            ...this.#introduce(runner, space),
            translations: this.#events.newsFor?.(runner.translations),
          });
        } catch {
          return; // The browser has no room. Whoever really needs a space will see the error.
        }
      }
    }
  }
}
