// Requests: something that ends later, and then calls back.
//
// What only reads goes to the container while the program does something else: `performLater`. All other work is done right
// when the program asks for it, and only its outcome waits until the loop looks at what is ready.

import { AsyncWrap } from './async.ts';
import { symbols } from './environment.ts';
import { later } from './door.ts';
import { beginRequest, endRequest, inThisRound, wakeUp, whenReady } from './loop.ts';

export const kUsePromises = symbols.fs_use_promises_symbol!;

/** Calls a method of an object that `lib/` has filled in, with everything that belongs to it. */
export function callBack(wrap: AsyncWrap & Record<PropertyKey, any>, name: PropertyKey, ...args: unknown[]): unknown {
  const callback = wrap[name];
  if (typeof callback !== 'function') return undefined;
  return AsyncWrap.enter(wrap, () => callback.apply(wrap, args));
}

export class FSReqCallback extends AsyncWrap {
  readonly #isBig: boolean;
  declare oncomplete: (error: unknown, value?: unknown) => void;

  constructor(isBig = false) {
    super('FSREQCALLBACK');
    this.#isBig = Boolean(isBig);
  }

  get bigint(): boolean {
    return this.#isBig;
  }
}
Object.defineProperty(FSReqCallback.prototype, 'bigint', { enumerable: false });

/** Is something being done whose error nobody can trace back to a line of the program? */
export let isDetached = false;

/**
 * Does something that returns a value or throws. Without a request, that is all. With one, the outcome arrives there
 * later.
 */
export function perform(request: unknown, act: () => unknown): unknown {
  if (request === undefined) return act();
  const { promise, end } = begin(request);
  finish(end, whenReady, act);
  return promise;
}

/** Tells a request about its outcome in the next round of the loop. */
export function answer(request: unknown, hasFailed: boolean, outcome: unknown): Promise<unknown> | undefined {
  const { promise, end } = begin(request);
  whenReady(() => end(hasFailed, outcome));
  return promise;
}

type End = (hasFailed: boolean, outcome: unknown) => void;

/** A request belongs to the place where the program has asked. So this comes before the work, and `end` calls back after it. */
export function begin(request: unknown): { promise?: Promise<unknown>; end: End } {
  if (request === kUsePromises) {
    const wrap = new AsyncWrap('FSREQPROMISE');
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    return { promise, end: (hasFailed, outcome) => void AsyncWrap.enter(wrap, () => (hasFailed ? reject(outcome) : resolve(outcome))) };
  }
  const wrap = request as FSReqCallback;
  return { end(hasFailed, outcome) {
    if (hasFailed) callBack(wrap, 'oncomplete', outcome);
    else if (outcome === undefined) callBack(wrap, 'oncomplete', null);
    else callBack(wrap, 'oncomplete', null, outcome);
  } };
}

/** Works out the outcome, and calls back with it when the loop says so. */
export function finish(end: End, when: (act: () => void) => void, act: () => unknown): void {
  let outcome: unknown;
  let hasFailed = false;
  isDetached = true;
  try {
    outcome = act();
  } catch (error) {
    outcome = error;
    hasFailed = true;
  } finally {
    isDetached = false;
  }
  when(() => end(hasFailed, outcome));
}

const EINTR = -4;

/** The process stays alive until `onAnswer` has the result of the call that `ask` makes, see `later`. `isOnce`: never again after EINTR. */
export function askLater(ask: () => number, onAnswer: (result: number) => void, isOnce = false): void {
  beginRequest();
  later(ask, (result) => {
    endRequest();
    if (result === EINTR && !isOnce) askLater(ask, onAnswer);
    else onAnswer(result);
  });
  // The loop sends what is left, and can sleep now: the browser may have called the program.
  wakeUp();
}

/** The same as `perform`, but the program goes on while the call of `ask` is on its way. `read` makes the outcome of its result. */
export function performLater(request: unknown, ask: () => number, read: (result: number) => unknown): unknown {
  if (request === undefined) return read(ask());
  const { promise, end } = begin(request);
  askLater(ask, (result) => finish(end, inThisRound, () => read(result)));
  return promise;
}
