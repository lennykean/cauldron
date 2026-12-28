// The event loop: what libuv does for Node, on the kernel's `epoll`.
//
// It runs in steps. A step makes at most one call into JavaScript, and then returns to the browser, which lets all
// promises go on that can. See turns.ts. So there is no nested loop here that would have to stop in the middle. The
// order of the phases is that of `uv_run`: timers, what is ready, immediates, closed handles.
//
// If there is nothing to do, there are no more steps until something happens: in the container, or in the browser. The
// thread does not sleep, because the browser has to be able to call it.

import { enterScope, clearContexts, hasTicks } from './async.ts';
import { call, goOnWithAnswers, sleep, takeEvents, view, wake, watchEvents } from './door.ts';
import { environment, Exit, Immediates } from './environment.ts';
import { now as clock } from './natives.ts';
import { EVENTS, exit, SMALL, STAT, SYS } from './system.ts';
import { lookForMail } from './threads.ts';
import { begin as beginTurns, endTurn, goOn, rest } from './turns.ts';

export const EPOLLIN = 1;
export const EPOLLPRI = 2;
export const EPOLLOUT = 4;
export const EPOLLERR = 8;
export const EPOLLHUP = 16;
export const EPOLLRDHUP = 0x2000;

/** What keeps the process alive. */
let handles = 0;
let requests = 0;

/** Something that can keep the process alive, as long as it is active and nobody has said otherwise. */
export class Keeper {
  #isActive = false;
  #isRefed = true;

  get isActive(): boolean {
    return this.#isActive;
  }

  setActive(isActive: boolean): void {
    if (isActive === this.#isActive) return;
    this.#isActive = isActive;
    if (this.#isRefed) handles += isActive ? 1 : -1;
  }

  setRef(isRefed: boolean): void {
    if (isRefed === this.#isRefed) return;
    this.#isRefed = isRefed;
    if (this.#isActive) handles += isRefed ? 1 : -1;
  }

  get hasRef(): boolean {
    return this.#isRefed;
  }
}

export function beginRequest(): void {
  requests++;
}

export function endRequest(): void {
  requests--;
}

const isAlive = (): boolean =>
  handles > 0 || requests > 0 || !ready.isEmpty || !closing.isEmpty || !soon.isEmpty
  || environment.immediates[Immediates.RefCount]! > 0 || hostWork > 0;

/** What the browser does for the program, such as compiling WebAssembly. */
let hostWork = 0;
export const beginHostWork = (): void => void hostWork++;
export function endHostWork(): void {
  hostWork--;
  wakeUp();
}

let isAsleep = false;

/** For everything that gives the loop something to do while no step runs: the browser has called. */
export function wakeUp(): void {
  if (isAsleep) wake();
}

function goToSleep(milliseconds: number): void {
  isAsleep = true;
  rest();
  void sleep(milliseconds).then(() => {
    isAsleep = false;
    updateTime();
    goOn();
  });
}

// --- Time -------------------------------------------------------------------------------------

/** The loop caches its time between phases. Node asks for a fresh value when starting a timer. */
let time = 0;
let began = 0;

export const loopTime = (): number => time;

export const updateTime = (): number => {
  time = Math.floor(clock() - began);
  return time;
};

/** When the next timers are due, or infinity. */
let due = Infinity;
const timer = new Keeper();
// `lib/` says it when the first timer comes that keeps the process alive.
timer.setRef(false);

export function scheduleTimer(duration: number): void {
  if (isAsleep) updateTime();
  // Never later than before: a batch may have stopped in the middle, for a promise that now sets a timer. `lib/` does
  // not know in the meantime that others are still due.
  due = Math.min(due, time + Math.max(duration, 1));
  timer.setActive(true);
  wakeUp();
}

export const refTimer = (isRefed: boolean): void => timer.setRef(isRefed);

/** Timers of our own bindings. `lib/` has a single one for all of its timers. */
const ownTimers = new Set<{ due: number; act: () => void }>();

/** Makes a call after some time, unless it is cancelled with the function that this returns. Keeps nothing alive. */
export function callAfter(duration: number, act: () => void): () => void {
  if (isAsleep) updateTime();
  const timer = { due: time + Math.max(duration, 1), act };
  ownTimers.add(timer);
  wakeUp();
  return () => void ownTimers.delete(timer);
}

function takeOwnTimer(): (() => void) | undefined {
  for (const timer of ownTimers) {
    if (timer.due > time) continue;
    ownTimers.delete(timer);
    return timer.act;
  }
  return undefined;
}

/** When the next timer of either kind is due. */
const nextDue = (): number => {
  let next = due;
  for (const timer of ownTimers) next = Math.min(next, timer.due);
  return next;
};

// --- Work ---------------------------------------------------------------------------------------

/** Calls to make, one in each step. Those that come along in the meantime wait for the next round of the loop. */
class Calls {
  #next: (() => void)[] = [];
  #batch: (() => void)[] = [];
  #at = 0;

  add(act: () => void): void {
    this.#next.push(act);
    wakeUp();
  }

  /** The rest of the current batch begins with this one. */
  addFirst(act: () => void): void {
    if (this.#at) this.#batch[--this.#at] = act;
    else this.#batch.unshift(act);
  }

  begin(): void {
    // Something may have come to the front since the batch was over.
    this.#batch = this.#at < this.#batch.length ? [...this.#batch.slice(this.#at), ...this.#next] : this.#next;
    this.#next = [];
    this.#at = 0;
  }

  /** Belongs to the current batch. */
  addLast(act: () => void): void {
    this.#batch.push(act);
  }

  take(): (() => void) | undefined {
    return this.#at < this.#batch.length ? this.#batch[this.#at++] : undefined;
  }

  get isEmpty(): boolean {
    return !this.#next.length && this.#at >= this.#batch.length;
  }
}

/** Calls that are ready to be made. */
const ready = new Calls();
/** The same for handles that were closed. */
const closing = new Calls();
/** What our own code wants to do in the next round, before the immediates. */
const soon = new Calls();

/** Makes a call as soon as the loop looks at what is ready. Until then, the process stays alive. */
export const whenReady = (act: () => void): void => ready.add(act);
export const whenClosed = (act: () => void): void => closing.add(act);
/** For a call that has done only a part of its work: the rest comes next, after all promises that can go on. */
export const continueNext = (act: () => void): void => ready.addFirst(act);
export const doSoon = (act: () => void): void => soon.add(act);

// --- Files that something can happen to -------------------------------------------------------------

/** Called with what has happened. Returns whether it has to be called again right away. */
export type Watcher = (events: number) => boolean | void;

interface Watch {
  /** The next file with the same number has another one. What comes late for this one is not meant for that. */
  id: number;
  events: number;
  watcher: Watcher;
}

const watches = new Map<number, Watch>();
let epoll = -1;
let lastId = 0;

/** Says what somebody wants to know about an open file. No events end it. Returns minus an error. */
export function watch(fd: number, events: number, watcher: Watcher): number {
  if (epoll < 0) {
    epoll = call(SYS.epoll_create1, 0x80000);
    if (epoll < 0) return epoll;
  }
  const old = watches.get(fd);
  if (old?.events === events) {
    old.watcher = watcher;
    return 0;
  }
  if (!events && !old) return 0;
  view.setUint32(EVENTS, events, true);
  const id = old?.id ?? ++lastId;
  view.setInt32(EVENTS + 8, fd, true);
  view.setInt32(EVENTS + 12, id, true);
  const action = !events ? 2 : old ? 3 : 1; // EPOLL_CTL_DEL, _MOD, _ADD
  const result = call(SYS.epoll_ctl, epoll, action, fd, EVENTS);
  if (!events) watches.delete(fd);
  else if (result >= 0) watches.set(fd, { id, events, watcher });
  return !events ? 0 : result;
}

/** Before an open file is closed: the kernel would forget it, but another one may get its number. */
export const unwatch = (fd: number): void => void watch(fd, 0, () => {});

/** Looks what has happened since the last time. */
function poll(): void {
  goOnWithAnswers();
  const found = takeEvents();
  lookForMail();
  updateTime();
  if (found) {
    const events = new DataView(found.buffer, found.byteOffset, found.length);
    for (let at = 0; at + 16 <= found.length; at += 16) {
      const [what, fd, id] = [events.getUint32(at, true), events.getInt32(at + 8, true), events.getInt32(at + 12, true)];
      const act = () => {
        const watch = watches.get(fd);
        // An earlier callback may have closed it.
        if (watch?.id === id && watch.watcher(what & (watch.events | EPOLLERR | EPOLLHUP))) ready.addFirst(act);
      };
      ready.addLast(act);
    }
  }
}

// --- Signals ----------------------------------------------------------------------------------------

/** What to do for the signals that somebody listens to. */
const listeners = new Map<number, Set<() => void>>();

const SIGNAL_INFO = 128;
const SIG_BLOCK = 0;
const SIG_UNBLOCK = 1;

/** Signals do not interrupt anything here: the kernel puts those that somebody listens to into this file. */
let signalFile = -1;

/** Signals arrive in this open file, or -1. */
export const signalFd = (): number => signalFile;

/** Takes the signals that the kernel has for this process. What follows from them happens in the loop, as in Node. */
export function takeSignals(): void {
  while (signalFile >= 0 && call(SYS.read, signalFile, STAT, SIGNAL_INFO) === SIGNAL_INFO) {
    for (const listener of listeners.get(view.getUint32(STAT, true)) ?? []) ready.addLast(listener);
  }
}

/** Says whether the kernel shall put a signal into the file, or do with it what it always does. */
function route(signal: number, isOurs: boolean): number {
  const signals = isOurs ? [...listeners.keys(), signal] : [...listeners.keys()];
  view.setBigUint64(SMALL, signals.reduce((mask, number) => mask | (1n << BigInt(number - 1)), 0n), true);
  const file = call(SYS.signalfd4, signalFile, SMALL, 8, 0x80000 | 0o4000);
  if (file < 0) return file;
  if (signalFile < 0) {
    signalFile = file;
    watch(file, EPOLLIN, takeSignals);
  }
  view.setBigUint64(SMALL, 1n << BigInt(signal - 1), true);
  return call(SYS.rt_sigprocmask, isOurs ? SIG_BLOCK : SIG_UNBLOCK, SMALL, 0, 8);
}

/** Listens to a signal. Returns minus an error. */
export function listenToSignal(signal: number, listener: () => void): number {
  const known = listeners.get(signal);
  if (known) return void known.add(listener), 0;
  // Nobody can listen to these two.
  if (signal === 9 || signal === 19) return -22;
  const result = route(signal, true);
  if (result >= 0) listeners.set(signal, new Set([listener]));
  return result;
}

export function forgetSignal(signal: number, listener: () => void): void {
  const known = listeners.get(signal);
  if (!known?.delete(listener) || known.size) return;
  listeners.delete(signal);
  route(signal, false);
}

/** Makes a call in this round of the loop, after everything else that is ready. */
export const inThisRound = (act: () => void): void => ready.addLast(act);

// --- Steps --------------------------------------------------------------------------------------------

const Phase = { Timers: 0, Poll: 1, Immediates: 2, Closing: 3, BeforeExit: 4, Exit: 5 } as const;

let phase: number = Phase.Timers;
/** Has any JavaScript run since the browser could speak last? */
let hasRun = true;

/** Ends a batch of callbacks in `lib/` in the middle, so that promises can go on. It continues with the next step. */
const pause = { toString: () => 'A batch of callbacks goes on in the next step' };
/** Is a batch running at the moment? */
let isBatch = false;

/** `runMicrotasks` in Node. Between two timers or immediates, only this can give promises their turn. */
export function runMicrotasks(): void {
  if (isBatch) throw pause;
}

/** Runs a part of the program, and deals with what it throws. Returns false if a batch has more to do. */
export function guard(act: () => void): boolean {
  hasRun = true;
  try {
    act();
    if (hasTicks()) environment.onTick.call(environment.process);
    return true;
  } catch (error) {
    if (error !== pause) environment.internalBinding('errors').triggerUncaughtException(error, false);
    return false;
  }
}

/** Runs a batch of `lib/`. Returns whether all of it is done. */
function runBatch(act: () => void): boolean {
  isBatch = true;
  hasRun = true;
  let isDone = false;
  try {
    enterScope(0, 0, environment.process, undefined, act);
    isDone = true;
  } catch (error) {
    clearContexts();
    if (error !== pause) {
      isBatch = false;
      environment.internalBinding('errors').triggerUncaughtException(error, false);
    }
  } finally {
    isBatch = false;
  }
  if (isDone && hasTicks()) guard(() => {});
  return isDone;
}

// Promises can interrupt a batch. A timer started in the meantime updates the clock, but the
// remaining callbacks still belong to the same call of Node's processTimers(now).
let batchTime: number | undefined;

function runTimers(): boolean {
  const now = (batchTime ??= time);
  const done = runBatch(() => {
    const next = environment.onTimers.call(environment.process, now);
    // Before the ticks, which can set a timer that is due earlier.
    if (next) {
      due = Math.max(Math.abs(next), now + 1);
      timer.setRef(next > 0);
    } else {
      due = Infinity;
      timer.setActive(false);
    }
  });
  if (done) batchTime = undefined;
  return done;
}

const hasImmediates = (): boolean =>
  environment.immediates[Immediates.Count] !== 0 || environment.immediates[Immediates.IsOutstanding] !== 0;

const runImmediates = (): boolean =>
  runBatch(() => environment.onImmediate.call(environment.process)) && !environment.immediates[Immediates.IsOutstanding];

/** How long to wait for something to happen, in milliseconds. */
function timeout(): number {
  if (!ready.isEmpty || !closing.isEmpty || !soon.isEmpty || environment.immediates[Immediates.RefCount]) return 0;
  return Math.max(nextDue() - time, 0);
}

/** Has the loop looked what is ready in this round? */
let hasPolled = false;

/**
 * One step: goes on until a part of the program has run. Then the browser has its turn, so this returns.
 */
function step(): void {
  for (;;) {
    if (hasTicks()) return void guard(() => {});
    let act: (() => void) | undefined;
    switch (phase) {
      case Phase.Timers:
        if (due <= time) {
          if (runTimers()) phase = Phase.Poll;
          return;
        }
        if ((act = takeOwnTimer())) return void guard(act);
        phase = Phase.Poll;
        break;
      case Phase.Poll:
        if (!hasPolled) {
          if (!isAlive()) {
            phase = Phase.BeforeExit;
            break;
          }
          if (hasRun && timeout()) {
            // The browser may have something to say, such as that nobody handles a promise.
            hasRun = false;
            return endTurn();
          }
          ready.begin();
          poll();
          // The last request may have finished without adding any work.
          if (!isAlive()) {
            phase = Phase.BeforeExit;
            break;
          }
          if (watches.size) watchEvents(epoll);
          // A callback may have used up the wait. poll() updates the clock and can add ready work.
          const wait = timeout();
          if (wait) {
            // A reply can cancel a due timer. In that case the browser still needs its turn.
            if (!hasListened()) return endTurn();
            return goToSleep(wait);
          }
          hasPolled = true;
        }
        if ((act = ready.take())) return void guard(act);
        hasPolled = false;
        soon.begin();
        phase = Phase.Immediates;
        break;
      case Phase.Immediates:
        if ((act = soon.take())) return void guard(act);
        if (hasImmediates()) {
          if (runImmediates()) beginClosing();
          return;
        }
        beginClosing();
        break;
      case Phase.Closing:
        if ((act = closing.take())) return void guard(act);
        updateTime();
        phase = Phase.Timers;
        break;
      case Phase.BeforeExit:
        if (!hasListened()) return endTurn();
        phase = isAlive() ? Phase.Timers : Phase.Exit;
        if (phase === Phase.Timers) break;
        return void guard(() => emit('beforeExit', exitCode()));
      case Phase.Exit:
        if (!hasListened()) return endTurn();
        if (!isAlive()) return leave();
        phase = Phase.Timers;
        break;
    }
  }
}

/** Could the browser say something since the program has run last? */
function hasListened(): boolean {
  const before = hasRun;
  hasRun = false;
  return !before;
}

function beginClosing(): void {
  closing.begin();
  phase = Phase.Closing;
}

const exitCode = (): number => (environment.exit[Exit.HasCode] ? environment.exit[Exit.Code]! : 0);

const emit = (name: string, code: number): void =>
  enterScope(0, 0, environment.process, undefined, () => environment.process.emit(name, code));

/** Nothing is left to do. */
function leave(): void {
  const { exit: fields } = environment;
  fields[Exit.IsExiting] = 1;
  if (!exitCode() && isWaitingForModule()) {
    fields[Exit.HasCode] = 1;
    fields[Exit.Code] = 13;
  }
  guard(() => emit('exit', exitCode()));
  exit(exitCode());
}

/** Is the program's main module still waiting for something that can never happen now? */
let isWaitingForModule = (): boolean => false;
export function setUnfinishedModule(check: () => boolean): void {
  isWaitingForModule = check;
}

/** Runs the program, and then the loop until nothing is left to do. */
export function run(main: () => void): void {
  began = clock();
  updateTime();
  let hasBegun = false;
  beginTurns(() => {
    if (hasBegun) return step();
    hasBegun = true;
    guard(main);
  });
}
