// Async contexts: which object made a callback happen. `AsyncWrap` and `InternalCallbackScope` in Node.

import { description, environment, Hook, Id, symbols, Tick } from './environment.ts';

const { hooks, ids } = environment;

const Providers = description.asyncWrap.Providers as Record<string, number>;
const providerNames = Object.fromEntries(Object.entries(Providers).map(([name, number]) => [number, name]));

export const newAsyncId = (): number => ++ids[Id.Counter]!;

export function pushContext(asyncId: number, triggerId: number, resource?: unknown): void {
  const at = hooks[Hook.StackLength]!;
  if (at * 2 >= environment.idStack.length) {
    const longer = new Float64Array(environment.idStack.length * 3);
    longer.set(environment.idStack);
    environment.idStack = longer;
    environment.internalBinding('async_wrap').async_ids_stack = longer;
  }
  environment.idStack[at * 2] = ids[Id.Execution]!;
  environment.idStack[at * 2 + 1] = ids[Id.Trigger]!;
  hooks[Hook.StackLength] = at + 1;
  ids[Id.Execution] = asyncId;
  ids[Id.Trigger] = triggerId;
  if (resource !== undefined) environment.resources[at] = resource;
}

/** Returns whether there is another context below. */
export function popContext(): boolean {
  const length = hooks[Hook.StackLength]!;
  if (!length) return false;
  const at = length - 1;
  ids[Id.Execution] = environment.idStack[at * 2]!;
  ids[Id.Trigger] = environment.idStack[at * 2 + 1]!;
  hooks[Hook.StackLength] = at;
  if (environment.resources.length > at) environment.resources.length = at;
  return at > 0;
}

export function clearContexts(): void {
  ids[Id.Execution] = 0;
  ids[Id.Trigger] = 0;
  hooks[Hook.StackLength] = 0;
  environment.resources.length = 0;
}

/** Tells the hooks about something that happens to an async id. They may not throw. */
function emit(field: number, callback: ((id: number) => void) | undefined, id: number): void {
  if (hooks[field] && callback) callback(id);
}

let destroyed: number[] = [];

/** Tells later that something is gone, as Node does. */
export function emitDestroy(id: number, soon: (act: () => void) => void): void {
  if (!hooks[Hook.Destroy]) return;
  if (!destroyed.length) {
    soon(() => {
      const list = destroyed;
      destroyed = [];
      for (const id of list) environment.onAsync.destroy?.(id);
    });
  }
  destroyed.push(id);
}

/** The base of everything that calls back later: handles and requests. Its state is invisible for `util.inspect`. */
export class AsyncWrap {
  #provider: number;
  #asyncId = 0;
  #triggerId = 0;
  #frame: unknown;

  constructor(provider: string) {
    this.#provider = Providers[provider] ?? 0;
    this.#begin(this);
  }

  #begin(resource: unknown): void {
    this.#asyncId = newAsyncId();
    const byDefault = ids[Id.DefaultTrigger]!;
    this.#triggerId = byDefault < 0 ? ids[Id.Execution]! : byDefault;
    this.#frame = environment.contextFrame;
    if (hooks[Hook.Init]) {
      environment.onAsync.init?.(this.#asyncId, providerNames[this.#provider], this.#triggerId, resource);
    }
  }

  getAsyncId(): number {
    return this.#asyncId;
  }

  getTriggerAsyncId(): number {
    return this.#triggerId;
  }

  asyncReset(resource: object = this): void {
    if (resource !== this) (this as any)[symbols.resource_symbol!] = resource;
    this.#begin(resource);
  }

  getProviderType(): number {
    return this.#provider;
  }

  /** Calls a function of `lib/` on behalf of `wrap`. Not a method, because message ports lose those, see handles.ts. */
  static enter<T>(wrap: AsyncWrap, act: () => T): T {
    return enterScope(wrap.#asyncId, wrap.#triggerId, wrap, wrap.#frame, act);
  }

  /** Begins again as something else. */
  static become(wrap: AsyncWrap, provider: string, resource: object): void {
    wrap.#provider = Providers[provider] ?? 0;
    wrap.asyncReset(resource);
  }

  /** Nothing will come from it any more. */
  static end(wrap: AsyncWrap, soon: (act: () => void) => void): void {
    if (wrap.#asyncId > 0) emitDestroy(wrap.#asyncId, soon);
    wrap.#asyncId = -1;
  }
}

/** Does something that may throw while a callback is still around it. Afterwards, the context is what it was before. */
export function keepContext<T>(act: () => T): T {
  const depth = hooks[Hook.StackLength]!;
  const frame = environment.contextFrame;
  try {
    return act();
  } finally {
    while (hooks[Hook.StackLength]! > depth) popContext();
    environment.contextFrame = frame;
  }
}

/**
 * Calls a function of `lib/` from outside, as `MakeCallback` does. `after` is what the end of such a call has to do
 * if no other one is around it: running what `process.nextTick` has collected.
 */
export function enterScope<T>(asyncId: number, triggerId: number, resource: unknown, frame: unknown, act: () => T): T {
  const before = environment.contextFrame;
  environment.contextFrame = frame;
  pushContext(asyncId, triggerId, resource);
  if (asyncId) emit(Hook.Before, environment.onAsync.before, asyncId);
  const result = act();
  if (asyncId) emit(Hook.After, environment.onAsync.after, asyncId);
  popContext();
  environment.contextFrame = before;
  return result;
}

/** Is there something for `processTicksAndRejections` to do? */
export const hasTicks = (): boolean =>
  environment.tick[Tick.IsScheduled] !== 0 || environment.tick[Tick.HasRejection] !== 0;
