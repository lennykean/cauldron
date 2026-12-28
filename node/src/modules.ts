// ES modules: how they are connected with each other, and in which order they run. This is the part of the language's
// specification that is called "Cyclic Module Records", with its names, and with functions as the code of modules.

import { DEFAULT, parseModule, rewrite, type ModuleCode, type Request } from './transform.ts';
import { keepsContexts } from './waiting.ts';
import { IMPORT, makeImport } from './imports.ts';
import { compileModule } from './stacks.ts';
import { description } from './environment.ts';
import { namespaces } from './bindings/types.ts';

/** `Module::Status` of V8. */
export const Status = { Uninstantiated: 0, Instantiating: 1, Instantiated: 2, Evaluating: 3, Evaluated: 4, Errored: 5 } as const;

const { defineProperty } = Object;
const { apply } = Reflect;
const { then } = Promise.prototype;
const EnginePromise = Promise;

/** `then` of the engine, whatever the program has done to it. */
const whenDone = (promise: Promise<unknown>, done: () => void, failed: (error: unknown) => void): void =>
  void apply(then, promise, [done, failed]);

interface Capability {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function makeCapability(): Capability {
  const capability = {} as Capability;
  capability.promise = new EnginePromise<void>((resolve, reject) => {
    capability.resolve = resolve;
    capability.reject = reject;
  });
  return capability;
}

/** Where a name that somebody imports really is. Without a name it is the object with all exports. */
interface Binding {
  module: ModuleRecord;
  name: string | undefined;
}
const AMBIGUOUS = Symbol('ambiguous');
type Resolution = Binding | typeof AMBIGUOUS | undefined;

/** What all modules have in common. */
export abstract class ModuleRecord {
  readonly url: string;
  /** The object that `import * as` gives, as soon as somebody wants it. */
  #namespace: object | undefined;
  #isNamespaceDone = false;

  constructor(url: string) {
    this.url = url;
  }

  abstract get status(): number;
  abstract get error(): unknown;
  /** Can this value change after the module has run? */
  abstract isMutable(name: string): boolean;
  /** Reads an export of its own. Throws if the variable has no value yet. */
  abstract read(name: string): unknown;
  abstract resolve(name: string, seen?: Map<ModuleRecord, Set<string>>): Resolution;
  abstract names(seen?: Set<ModuleRecord>): Set<string>;
  /** The steps "Link" and "Evaluate". */
  abstract link(): void;
  abstract evaluate(): Promise<void>;
  /** The same for modules that do not wait. Throws what the module throws. */
  evaluateNow(): void {
    const promise = this.evaluate();
    // Nobody else sees this promise.
    whenDone(promise, () => {}, () => {});
    if (this.status === Status.Errored) throw this.error;
  }
  /** Does this module, or one that it needs, wait outside of functions? */
  abstract isAsync(seen?: Set<ModuleRecord>): boolean;

  get namespace(): object {
    if (!this.#namespace) {
      this.#namespace = Object.create(null) as object;
      namespaces.add(this.#namespace);
      defineProperty(this.#namespace, Symbol.toStringTag, { value: 'Module' });
      for (const name of [...this.names()].sort((a, b) => (a < b ? -1 : 1))) {
        const binding = this.resolve(name);
        if (typeof binding !== 'object') continue;
        const get = binding.name === undefined ? () => binding.module.namespace : () => binding.module.read(binding.name!);
        defineProperty(this.#namespace, name, { get, enumerable: true, configurable: true });
      }
      Object.preventExtensions(this.#namespace);
      this.finishNamespace();
    }
    return this.#namespace;
  }

  /**
   * Makes ordinary properties of all values that do not change any more. The engine is fast with these. A real
   * namespace says that they are writable, and refuses to write them. These here say that they are not.
   */
  finishNamespace(): void {
    if (!this.#namespace || this.#isNamespaceDone || this.status !== Status.Evaluated) return;
    let isDone = true;
    for (const name of Object.keys(this.#namespace)) {
      const { module, name: own } = this.resolve(name) as Binding;
      if (own !== undefined && module.isMutable(own)) continue;
      if (own !== undefined && module.status !== Status.Evaluated) {
        isDone = false;
        continue;
      }
      const value = own === undefined ? module.namespace : module.read(own);
      defineProperty(this.#namespace, name, { value, enumerable: true, writable: false, configurable: false });
    }
    if (!isDone) return;
    this.#isNamespaceDone = true;
    Object.seal(this.#namespace);
  }
}

type Update = (index: number, value: unknown) => void;

/** A module that JavaScript of `lib/` fills: one of Node's own, a CommonJS module, JSON and others. */
export class SyntheticModule extends ModuleRecord {
  readonly #names: string[];
  readonly #values = new Map<string, unknown>();
  #steps: (() => void) | undefined;
  #status: number = Status.Uninstantiated;
  #error: unknown;
  #evaluation: Promise<void> | undefined;
  /** Modules that have taken values as constants. */
  readonly #takers: { name: string; index: number; update: Update }[] = [];

  constructor(url: string, names: string[], steps: () => void) {
    super(url);
    this.#names = names;
    this.#steps = steps;
  }

  get status() { return this.#status; }
  get error() { return this.#error; }

  // `syncBuiltinESMExports` changes those of Node's own modules.
  isMutable() { return this.url.startsWith('node:'); }
  read(name: string) { return this.#values.get(name); }
  resolve(name: string): Resolution { return this.#names.includes(name) ? { module: this, name } : undefined; }
  names() { return new Set(this.#names); }
  isAsync() { return false; }

  /** Tells a module when a value changes that it has taken. */
  follow(name: string, index: number, update: Update): void {
    this.#takers.push({ name, index, update });
  }

  setExport(name: string, value: unknown): void {
    if (!this.#names.includes(name)) throw new ReferenceError(`Export '${name}' is not defined in module`);
    if (this.#values.has(name) && Object.is(this.#values.get(name), value)) return;
    this.#values.set(name, value);
    for (const taker of this.#takers) if (taker.name === name) taker.update(taker.index, value);
  }

  link(): void {
    if (this.#status === Status.Uninstantiated) this.#status = Status.Instantiated;
  }

  /** Runs it. Throws what the steps throw. */
  run(): void {
    if (this.#status === Status.Errored) throw this.#error;
    if (this.#status !== Status.Instantiated) return;
    this.#status = Status.Evaluating;
    try {
      this.#steps?.();
    } catch (error) {
      this.#status = Status.Errored;
      this.#error = error;
      throw error;
    } finally {
      this.#steps = undefined;
    }
    this.#status = Status.Evaluated;
    this.finishNamespace();
  }

  // Everything here happens at once.
  evaluate(): Promise<void> {
    if (!this.#evaluation) {
      const { promise, resolve, reject } = makeCapability();
      this.#evaluation = promise;
      try {
        this.run();
        resolve();
      } catch (error) {
        reject(error);
      }
    }
    return this.#evaluation;
  }
}

/** What programs may import from Node itself. */
const OWN_MODULES = new Set(description.builtins.filter((id) => !id.startsWith('internal/')));

/** The order in which modules that wait have started. */
let evaluationOrder = 0;

type Body = (...values: unknown[]) => unknown;

/** What `import.meta` is, from Node's loader. */
type InitializeMeta = (id: symbol, meta: object, wrap: object) => void;
let initializeMeta: InitializeMeta | undefined;
export const setMetaCallback = (callback: InitializeMeta): void => void (initializeMeta = callback);

/** Says that an import does not exist, with its place. */
export class LinkError extends Error {
  readonly module: SourceModule;
  readonly start: number;
  readonly end: number;

  constructor(module: SourceModule, start: number, end: number, message: string) {
    super(message);
    this.module = module;
    this.start = start;
    this.end = end;
  }
}

/** An ES module from a text. */
export class SourceModule extends ModuleRecord {
  source: string;
  readonly #id: symbol;
  readonly #wrap: object;
  #code: ModuleCode;
  /** The function with constants for all imports. */
  #body: Body | undefined;
  linked: ModuleRecord[] | undefined;

  #status: 'unlinked' | 'linking' | 'linked' | 'evaluating' | 'evaluating-async' | 'evaluated' = 'unlinked';
  #hasFailed = false;
  #error: unknown;
  /** Do modules need each other here? Then the functions of a module have to exist before it runs. */
  #isCyclic = false;
  /** Goes on with a function that has only declared its functions so far. */
  #resume: (() => unknown) | undefined;
  readonly #getters = new Map<string, () => unknown>();

  #index = 0;
  #ancestorIndex = 0;
  #cycleRoot: SourceModule = this;
  #order = 0;
  #pending = 0;
  #parents: SourceModule[] = [];
  #capability: Capability | undefined;

  constructor(url: string, source: string, id: symbol, wrap: object) {
    super(url);
    this.source = source;
    this.#id = id;
    this.#wrap = wrap;
    this.#code = parseModule(source, keepsContexts(source));
    // The engine finds errors that acorn does not know, and it is the one whose opinion counts.
    this.#body = this.#compile(new Map());
  }

  get requests(): Request[] { return this.#code.requests; }
  get hasAwait(): boolean { return this.#code.hasAwait; }
  get error() { return this.#error; }

  get status(): number {
    if (this.#hasFailed) return Status.Errored;
    switch (this.#status) {
      case 'unlinked': return Status.Uninstantiated;
      case 'linking': return Status.Instantiating;
      case 'linked': return Status.Instantiated;
      case 'evaluating': return Status.Evaluating;
      default: return Status.Evaluated;
    }
  }

  /** Has it run to its end? */
  get #isDone(): boolean { return this.#status === 'evaluated' && !this.#hasFailed; }

  isMutable(name: string): boolean {
    return !this.#isDone || this.#code.mutable.has(this.#code.exports.get(name)!);
  }

  read(name: string): unknown {
    const get = this.#getters.get(name);
    if (!get) throw new ReferenceError(`Cannot access '${name}' before initialization`);
    return get();
  }

  // ResolveExport
  resolve(name: string, seen = new Map<ModuleRecord, Set<string>>()): Resolution {
    const names = seen.get(this) ?? new Set();
    if (names.has(name)) return undefined;
    seen.set(this, names.add(name));
    if (this.#code.exports.has(name)) return { module: this, name };
    const again = this.#code.reexports.get(name);
    if (again) {
      const module = this.linked![again.request]!;
      return again.name === undefined ? { module, name: undefined } : module.resolve(again.name, seen);
    }
    if (name === 'default') return undefined;
    let found: Binding | undefined;
    for (const request of this.#code.stars) {
      const binding = this.linked![request]!.resolve(name, seen);
      if (binding === AMBIGUOUS) return AMBIGUOUS;
      if (!binding) continue;
      if (found && (found.module !== binding.module || found.name !== binding.name)) return AMBIGUOUS;
      found = binding;
    }
    return found;
  }

  // GetExportedNames
  names(seen = new Set<ModuleRecord>()): Set<string> {
    if (seen.has(this)) return new Set();
    seen.add(this);
    const names = new Set([...this.#code.exports.keys(), ...this.#code.reexports.keys()]);
    for (const request of this.#code.stars) {
      for (const name of this.linked![request]!.names(seen)) if (name !== 'default') names.add(name);
    }
    return names;
  }

  isAsync(seen = new Set<ModuleRecord>()): boolean {
    if (seen.has(this)) return false;
    seen.add(this);
    return this.#code.hasAwait || this.linked!.some((module) => module.isAsync(seen));
  }

  link(): void {
    const stack: SourceModule[] = [];
    try {
      this.#link(stack, 0);
    } catch (error) {
      for (const module of stack) module.#status = 'unlinked';
      throw error;
    }
  }

  // InnerModuleLinking
  #link(stack: SourceModule[], start: number): number {
    if (this.#status !== 'unlinked') return start;
    this.#status = 'linking';
    this.#index = this.#ancestorIndex = start;
    let index = start + 1;
    stack.push(this);
    for (const module of this.linked!) {
      if (!(module instanceof SourceModule)) {
        module.link();
        continue;
      }
      index = module.#link(stack, index);
      if (module === this) this.#isCyclic = true;
      if (module.#status === 'linking') this.#ancestorIndex = Math.min(this.#ancestorIndex, module.#ancestorIndex);
    }
    this.#checkImports();
    if (this.#ancestorIndex !== this.#index) return index;
    const members = stack.splice(stack.indexOf(this));
    for (const module of members) {
      module.#status = 'linked';
      if (members.length > 1) module.#isCyclic = true;
    }
    for (const module of members) if (module.#isCyclic) module.#declare();
    return index;
  }

  /** Does everything exist that this module wants from others? */
  #checkImports(): void {
    const check = (request: number, name: string | undefined, start: number, end: number): void => {
      if (name === undefined) return;
      const { specifier } = this.#code.requests[request]!;
      const binding = this.linked![request]!.resolve(name);
      if (binding === AMBIGUOUS) {
        throw new LinkError(this, start, end, `The requested module '${specifier}' contains conflicting star exports for name '${name}'${this.#conflict(request, name)}`);
      }
      if (!binding) {
        throw new LinkError(this, start, end, `The requested module '${specifier}' does not provide an export named '${name}'`);
      }
    };
    for (const { request, name, start, end } of this.#code.reexports.values()) check(request, name, start, end);
    for (const { request, name, start, end } of this.#code.imports) check(request, name, start, end);
  }

  #conflict(request: number, name: string): string {
    const module = this.linked![request]!;
    if (!(module instanceof SourceModule)) return '';
    const others = module.#code.stars.filter((star) => typeof module.linked![star]!.resolve(name) === 'object');
    const other = others.length > 1 ? module.#code.requests[others[1]!]!.specifier : undefined;
    return other ? ` with the previous requested module '${other}'` : '';
  }

  /** Compiles the module. `others` are the expressions for imports that are no constants. */
  #compile(others: Map<string, string>, spaces: string[] = [], isPaused = false): Body {
    const { hasAwait, exports, imports } = this.#code;
    let { code, shifts } = this.#code;
    if (others.size) ({ code, shifts } = rewrite(this.source, this.#code, others));
    const constants = imports.map(({ local }) => local).filter((local) => !others.has(local));
    const live = this.#follows.map((index) => imports[index]!.local);
    const setter = live.length
      ? `,(í,íset)=>{switch(í){${live.map((local, index) => `case ${index}:${local}=íset;break;`).join('')}}}` : '';
    const getters = [...exports.values()].map((local) => `()=>${local}`).join(',');
    const start = isPaused ? (hasAwait ? 'await ístart;' : 'yield;') : '';
    return compileModule(code, this.url, {
      kind: hasAwait ? 'async function' : isPaused ? 'function*' : 'function',
      params: [IMPORT, 'íexports', 'ístart', ...spaces, ...constants],
      // Functions with a default name have to get it before anybody sees them.
      prologue: `'use strict';íexports([${getters}]${setter});${start}`,
      shifts,
    });
  }

  /** The imports from Node's own modules, which can change. */
  get #follows(): number[] {
    const { imports, requests } = this.#code;
    return imports.flatMap(({ request, name }, index) => {
      const { specifier } = requests[request]!;
      const isOwn = specifier.startsWith('node:') || OWN_MODULES.has(specifier);
      return isOwn && name !== undefined && name !== 'default' ? [index] : [];
    });
  }

  /** Receives the functions that read the exports. */
  readonly #receive = (getters: (() => unknown)[], update?: Update): void => {
    [...this.#code.exports.keys()].forEach((name, index) => this.#getters.set(name, getters[index]!));
    if (!update) return;
    this.#follows.forEach((at, index) => {
      const { request, name } = this.#code.imports[at]!;
      const binding = this.linked![request]!.resolve(name!) as Binding;
      if (binding.module instanceof SyntheticModule) binding.module.follow(binding.name!, index, update);
    });
  };

  /** `import` for this module, as the code calls it. */
  #makeImport(): Function | undefined {
    if (!this.#code.usesImport) return undefined;
    const importModule = makeImport(this.#id, this.url);
    let meta: object | undefined;
    const [id, wrap] = [this.#id, this.#wrap];
    defineProperty(importModule, 'meta', {
      get() {
        if (!meta) {
          meta = Object.create(null) as object;
          initializeMeta?.(id, meta, wrap);
        }
        return meta;
      },
    });
    return importModule;
  }

  /** Calls the function. What is not constant yet becomes a property of the module that has it. */
  #call(isPaused: boolean, start?: Promise<void>): unknown {
    const { imports } = this.#code;
    const others = new Map<string, string>();
    const spaces: object[] = [];
    const values: unknown[] = [];
    for (const { request, name, local } of imports) {
      const module = this.linked![request]!;
      if (name === undefined) {
        values.push(module.namespace);
        continue;
      }
      const binding = module.resolve(name) as Binding;
      if (binding.name === undefined) {
        values.push(binding.module.namespace);
      } else if (binding.module instanceof SyntheticModule ? isPaused : isPaused || binding.module.isMutable(binding.name)) {
        const space = binding.module instanceof SourceModule ? binding.module.#space : binding.module.namespace;
        let index = spaces.indexOf(space);
        if (index < 0) index = spaces.push(space) - 1;
        others.set(local, /^[\w$]+$/.test(binding.name) ? `í${index}.${binding.name}` : `í${index}[${JSON.stringify(binding.name)}]`);
      } else {
        values.push(binding.module.read(binding.name));
      }
    }
    const body = others.size || isPaused
      ? this.#compile(others, spaces.map((_, index) => `í${index}`), isPaused) : this.#body!;
    this.#body = undefined;
    return apply(body, undefined, [this.#makeImport(), this.#receive, start, ...spaces, ...values]);
  }

  /** The exports of this module itself, for those that cannot take the values as constants. */
  #spaceObject: object | undefined;
  get #space(): object {
    if (!this.#spaceObject) {
      this.#spaceObject = Object.create(null) as object;
      for (const name of this.#code.exports.keys()) {
        defineProperty(this.#spaceObject, name, { get: () => this.read(name), configurable: true });
      }
    }
    return this.#spaceObject;
  }

  /** Lets the function declare what it has, and stops before its first statement. */
  #declare(): void {
    if (this.#code.hasAwait) {
      const { promise, resolve } = makeCapability();
      const running = this.#call(true, promise) as Promise<void>;
      this.#resume = () => (resolve(), running);
    } else {
      const generator = this.#call(true) as Generator;
      generator.next();
      this.#resume = () => generator.next();
    }
  }

  /** Runs the code of this module. With `await` outside of functions, it returns a promise. */
  #execute(): unknown {
    const resume = this.#resume;
    this.#resume = undefined;
    return resume ? resume() : this.#call(false);
  }

  /** Nothing of the text is needed any more. */
  #finish(): void {
    this.#status = 'evaluated';
    this.source = '';
    const { exports, mutable } = this.#code;
    if (exports.get('default') === DEFAULT) nameDefault(this.read('default'));
    if (this.#spaceObject) {
      for (const [name, local] of exports) {
        if (!mutable.has(local)) defineProperty(this.#spaceObject, name, { value: this.read(name), configurable: true });
      }
    }
    this.#code = { ...this.#code, code: '', program: undefined!, edits: [], imports: [] };
    this.finishNamespace();
  }

  #fail(error: unknown): void {
    this.#status = 'evaluated';
    this.#hasFailed = true;
    this.#error = error;
  }

  // Evaluate
  evaluate(): Promise<void> {
    const module = this.#status === 'evaluating-async' || this.#status === 'evaluated' ? this.#cycleRoot : this;
    if (module.#capability) return module.#capability.promise;
    const capability = module.#capability = makeCapability();
    const stack: SourceModule[] = [];
    try {
      module.#evaluate(stack, 0);
      if (!module.#order) capability.resolve();
    } catch (error) {
      for (const failed of stack) failed.#fail(error);
      if (!stack.length && !module.#hasFailed) module.#fail(error);
      capability.reject(error);
    }
    return capability.promise;
  }

  // InnerModuleEvaluation
  #evaluate(stack: SourceModule[], start: number): number {
    if (this.#status === 'evaluating-async' || this.#status === 'evaluated') {
      if (this.#hasFailed) throw this.#error;
      return start;
    }
    if (this.#status === 'evaluating') return start;
    this.#status = 'evaluating';
    this.#index = this.#ancestorIndex = start;
    this.#pending = 0;
    let index = start + 1;
    stack.push(this);
    for (const required of this.linked!) {
      if (!(required instanceof SourceModule)) {
        (required as SyntheticModule).run();
        continue;
      }
      index = required.#evaluate(stack, index);
      let module = required;
      if (module.#status === 'evaluating') {
        this.#ancestorIndex = Math.min(this.#ancestorIndex, module.#ancestorIndex);
      } else {
        module = module.#cycleRoot;
        if (module.#hasFailed) throw module.#error;
      }
      if (module.#order) {
        this.#pending++;
        module.#parents.push(this);
      }
    }
    if (this.#pending || this.#code.hasAwait) {
      this.#order = ++evaluationOrder;
      if (!this.#pending) this.#executeAsync();
    } else {
      this.#execute();
    }
    if (this.#ancestorIndex !== this.#index) return index;
    const members = stack.splice(stack.indexOf(this));
    for (const module of members) {
      module.#cycleRoot = this;
      if (module.#order) module.#status = 'evaluating-async';
      else module.#status = 'evaluated';
    }
    for (const module of members) if (!module.#order) module.#finish();
    return index;
  }

  // ExecuteAsyncModule
  #executeAsync(): void {
    whenDone(this.#execute() as Promise<void>, () => this.#fulfilled(), (error) => this.#rejected(error));
  }

  #settle(): void {
    this.#order = 0;
    this.#finish();
    this.#capability?.resolve();
  }

  // AsyncModuleExecutionFulfilled
  #fulfilled(): void {
    if (this.#status === 'evaluated') return;
    const list: SourceModule[] = [];
    this.#gather(list);
    this.#settle();
    list.sort((a, b) => a.#order - b.#order);
    for (const module of list) {
      if (module.#status === 'evaluated') continue;
      if (module.#code.hasAwait) {
        module.#executeAsync();
        continue;
      }
      try {
        module.#execute();
      } catch (error) {
        module.#rejected(error);
        continue;
      }
      module.#settle();
    }
  }

  // GatherAvailableAncestors
  #gather(list: SourceModule[]): void {
    for (const module of this.#parents) {
      if (list.includes(module) || module.#cycleRoot.#hasFailed) continue;
      if (--module.#pending) continue;
      list.push(module);
      if (!module.#code.hasAwait) module.#gather(list);
    }
  }

  // AsyncModuleExecutionRejected
  #rejected(error: unknown): void {
    if (this.#status === 'evaluated') return;
    this.#order = 0;
    this.#fail(error);
    for (const module of this.#parents) module.#rejected(error);
    this.#capability?.reject(error);
  }
}

/** Gives a function or class without a name the one that the language gives it. */
function nameDefault(value: unknown): void {
  if (typeof value !== 'function') return;
  const name = Object.getOwnPropertyDescriptor(value, 'name');
  if (name?.value === DEFAULT) defineProperty(value, 'name', { value: 'default', configurable: true });
}

/** What `require` returns for a module with a default export: the same exports, and a mark for tools. */
export function makeFacade(original: ModuleRecord): object {
  const facade = new SourceModule(
    'node:internal/require_module_default_facade',
    "export * from 'original'; export { default } from 'original'; export const __esModule = true;",
    Symbol('facade'),
    {},
  );
  facade.linked = facade.requests.map(() => original);
  facade.link();
  void facade.evaluate();
  return facade.namespace;
}
