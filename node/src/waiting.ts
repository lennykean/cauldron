// Contexts of `AsyncLocalStorage` where V8 would keep them: across `await`, and for callbacks of promises.

import { applyEdits, CONTEXT, contextEdits, withBodyStarts } from './awaits.ts';
import { environment } from './environment.ts';
import { shiftsOf, type Shifts } from './transform.ts';

const { apply, defineProperty } = Reflect;
const nativeThen = Promise.prototype.then;
type Callback = ((value: any) => unknown) | null | undefined;

/** Has a program set a context yet? Until then, there is nothing to keep. */
let isActive = false;

/** The callback, in the context of now. */
function keep(callback: Callback): Callback {
  if (typeof callback !== 'function') return callback;
  const frame = environment.contextFrame;
  return (value) => {
    const before = environment.contextFrame;
    environment.contextFrame = frame;
    try {
      return callback(value);
    } finally {
      environment.contextFrame = before;
    }
  };
}

const { then } = {
  then(this: Promise<unknown>, done: Callback, failed: Callback): unknown {
    return apply(nativeThen, this, isActive ? [keep(done), keep(failed)] : [done, failed]);
  },
};

const setThen = (value: unknown): void =>
  void defineProperty(Promise.prototype, 'then', { value, writable: true, enumerable: false, configurable: true });

/** For the time in which `lib/` takes its functions from the global objects. `act` does that. */
export function prepareContexts(act: () => void): void {
  defineProperty(globalThis, CONTEXT, {
    value: Object.freeze({
      get now(): unknown { return environment.contextFrame; },
      set now(frame: unknown) { environment.contextFrame = frame; },
    }),
  });
  setThen(then);
  act();
  // The browser is faster with its own.
  setThen(nativeThen);
}

export function setFrame(frame: unknown): void {
  environment.contextFrame = frame;
  if (isActive || frame === undefined) return;
  isActive = true;
  // A program may have replaced it as well.
  if (Promise.prototype.then === nativeThen) setThen(then);
}

let isUsed = false;

/**
 * Must this code keep contexts? Reading code takes a tenth of a second for each megabyte, so this begins with the
 * first file that has the name in it. Files that were loaded before that one lose the context.
 */
export function keepsContexts(code: string): boolean {
  isUsed ||= code.includes('AsyncLocalStorage');
  return isUsed && /\bawait\b/.test(code);
}

let Parser: any;

/** Code that keeps contexts, and what has moved in it. */
export function followContexts(code: string): { code: string; shifts?: Shifts } {
  if (!keepsContexts(code)) return { code };
  Parser ??= withBodyStarts(environment.requireBuiltin('internal/deps/acorn/acorn/dist/acorn').Parser);
  let edits;
  try {
    const options = { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true };
    edits = contextEdits(new Parser(options, code).parse());
  } catch {
    // The engine will say what is wrong.
    return { code };
  }
  return { code: applyEdits(code, edits), shifts: shiftsOf(code, edits) };
}
