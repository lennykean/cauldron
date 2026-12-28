// What Node's C++ calls the environment: the state that its JavaScript and the bindings share. The arrays have the
// layout that `lib/` expects, see src/env.h in Node.

import description from '../data/node-24.json';

/** Everything that was read from the real Node, see scripts/describe.ts. */
export { description };

/** What is known about the program that this process runs. */
export interface Program {
  args: string[];
  env: string[];
  /** The path of the program file, as the caller of `execve` wrote it. */
  file: string;
  /** What runs instead of a file, if the worker has loaded it. */
  main?: LoadedProgram;
}

/** A program that came with the worker, and not from the container. The page has loaded it as a script, which the browser keeps ready. */
export interface LoadedProgram {
  /** Where it says that it is. */
  file: string;
  /** As Node calls every CommonJS module. */
  run(this: unknown, exports: unknown, require: unknown, module: unknown, filename: string, dirname: string): void;
}

export type Callback = (...args: any[]) => any;

/** `AsyncHooks::Fields` and `UidFields`. */
export const Hook = {
  Init: 0, Before: 1, After: 2, Destroy: 3, PromiseResolve: 4, Totals: 5, Check: 6, StackLength: 7, UsesResource: 8,
} as const;
export const Id = { Execution: 0, Trigger: 1, Counter: 2, DefaultTrigger: 3 } as const;

/** `TickInfo::Fields` and `ImmediateInfo::Fields`. */
export const Tick = { IsScheduled: 0, HasRejection: 1 } as const;
export const Immediates = { Count: 0, RefCount: 1, IsOutstanding: 2 } as const;

/** `ExitInfoField`. */
export const Exit = { IsExiting: 0, Code: 1, HasCode: 2 } as const;

const symbolsOf = (names: string[], describe: (name: string) => string): Record<string, symbol> =>
  Object.fromEntries(names.map((name) => [name, Symbol(describe(name))]));

/** Symbols that `lib/` gets by name. */
export const symbols = symbolsOf(Object.keys(description.symbols), (name) => (description.symbols as Record<string, string>)[name]!);
export const privateSymbols = symbolsOf(description.privateSymbols, (name) => `node:${name}`);

/** What the `node` of cli/tools needs to find us. */
export const SOCKET_VARIABLE = 'CAULDRON_NODE=';

export const environment = {
  /** Where a program in the container asks for another Node, see starter.ts. */
  nodeSocket: '',
  process: undefined as any,
  primordials: { __proto__: null } as any,
  perContext: {} as any,
  requireBuiltin: undefined as unknown as (id: string) => any,
  internalBinding: undefined as unknown as (name: string) => any,
  program: { args: ['node'], env: [], file: 'node' } as Program,
  execPath: '/opt/cauldron/libexec/node',
  /** The arguments for Node itself, and those for the script with the name of the program. */
  execArgv: [] as string[],
  argv: ['node'] as string[],
  options: {} as Record<string, any>,

  hooks: new Uint32Array(9),
  ids: new Float64Array(4),
  idStack: new Float64Array(32),
  resources: [] as any[],
  tick: new Uint8Array(2),
  immediates: new Uint32Array(3),
  timeouts: new Int32Array(1),
  exit: new Int32Array(3),

  /** Set by `lib/` while it starts. */
  onTick: (() => {}) as Callback,
  onImmediate: (() => {}) as Callback,
  onTimers: (() => 0) as Callback,
  onRejection: (() => {}) as Callback,
  onAsync: {} as { init?: Callback; before?: Callback; after?: Callback; destroy?: Callback; promise_resolve?: Callback },
  /** What `AsyncLocalStorage` keeps for the code that runs now. */
  contextFrame: undefined as unknown,

  /** What this thread was started with, unless it is the first one. See threads.ts. */
  thread: undefined as object | undefined,

  /** Contexts of the module `vm`, see contexts.ts. */
  makeContext: (() => { throw new Error('Contexts are not there yet'); }) as Callback,
  runInContext: (() => { throw new Error('Contexts are not there yet'); }) as Callback,
  compileInContext: (() => { throw new Error('Contexts are not there yet'); }) as Callback,
};

environment.ids[Id.Counter] = 1;
environment.ids[Id.DefaultTrigger] = -1;
environment.hooks[Hook.Check] = 1;

/**
 * V8's private symbols: a property with one is visible to nobody. An accessor on `Object.prototype` keeps the
 * values aside, because these symbols would show up in `util.inspect` and `Reflect.ownKeys` otherwise.
 */
export function hidePrivateSymbols(): void {
  for (const symbol of Object.values(privateSymbols)) {
    const values = new WeakMap<object, unknown>();
    const get = values.get.bind(values);
    const set = values.set.bind(values);
    Object.defineProperty(Object.prototype, symbol, {
      configurable: false,
      enumerable: false,
      get() {
        return get(this);
      },
      set(value) {
        set(this, value);
      },
    });
  }
}
