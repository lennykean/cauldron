// `internalBinding('module_wrap')`: ES modules for the loader in `lib/`. module_wrap.cc.

import { description, environment, privateSymbols, symbols } from '../environment.ts';
import { codedError } from '../failures.ts';
import { setImportCallback } from '../imports.ts';
import { LinkError, makeFacade, setMetaCallback, SourceModule, Status, SyntheticModule, type ModuleRecord } from '../modules.ts';
import { findSyntaxError } from '../syntax.ts';
import { comment } from './contextify.ts';
import { appendLine, type Place } from './errors.ts';

const idSymbol = privateSymbols.host_defined_option_symbol!;
const sourceMapSymbol = privateSymbols.source_map_data_private_symbol!;

/** The line of a text with this place. */
function placeIn(code: string, file: string, start: number, end: number): Place {
  const before = code.slice(0, start).split(/\r?\n/);
  const column = before.at(-1)!.length;
  const text = code.slice(start - column).split(/\r?\n/, 1)[0]!;
  return { file, line: before.length, column, length: end - start, text };
}

class ModuleWrap {
  declare url: string;
  declare synthetic: boolean;
  declare hasTopLevelAwait?: boolean;
  declare sourceURL?: string;
  declare sourceMapURL?: string;
  #module: ModuleRecord;
  #sourceObject: unknown;

  constructor(
    url: string, context: object | undefined, code: string | string[], stepsOrLine: (() => void) | number, exportsOrColumn?: unknown,
    idOrCache?: symbol | ArrayBufferView,
  ) {
    if (context !== undefined) throw new Error('ES modules in contexts of the module vm are not there yet');
    if (typeof code === 'string') {
      const id = typeof idOrCache === 'symbol' ? idOrCache : Symbol(url);
      Object.defineProperty(this, idSymbol, { value: id });
      this.#module = compile(url, code, id, this);
      this.hasTopLevelAwait = (this.#module as SourceModule).hasAwait;
      this.sourceURL = comment(code, 'sourceURL');
      this.sourceMapURL = comment(code, 'sourceMappingURL');
      if (idOrCache && typeof idOrCache !== 'symbol') {
        throw codedError(Error, 'ERR_VM_MODULE_CACHED_DATA_REJECTED', 'cachedData buffer was rejected');
      }
    } else {
      this.#module = new SyntheticModule(url, code, (stepsOrLine as () => void).bind(this));
    }
    this.synthetic = typeof code !== 'string';
    this.url = url;
    if (this.synthetic && typeof exportsOrColumn === 'object' && exportsOrColumn) {
      (this as any)[symbols.imported_cjs_symbol!] = exportsOrColumn;
    }
    // The prototype of this class has none itself, so the general way of `hidePrivateSymbols` does not reach it.
    Object.defineProperty(this, sourceMapSymbol, { value: undefined, writable: true });
  }

  static recordOf(wrap: ModuleWrap): ModuleRecord {
    return wrap.#module;
  }

  getModuleRequests() {
    return this.#module instanceof SourceModule ? [...this.#module.requests] : [];
  }

  link(modules: ModuleWrap[]) {
    if (this.#module instanceof SourceModule) this.#module.linked = modules.map((wrap) => wrap.#module);
  }

  instantiate() {
    const module = this.#module;
    if (module instanceof SourceModule && !module.linked) {
      throw codedError(Error, 'ERR_VM_MODULE_LINK_FAILURE', 'module is not linked');
    }
    try {
      module.link();
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      const failure = new SyntaxError(error.message);
      appendLine(failure, placeIn(error.module.source, error.module.url, error.start, error.end));
      throw failure;
    }
  }

  evaluate(_timeout: number, _breakOnSigint: boolean) {
    return this.#module.evaluate();
  }

  evaluateSync() {
    this.#module.evaluateNow();
    return this.#module.namespace;
  }

  setExport(name: string, value: unknown) {
    (this.#module as SyntheticModule).setExport(name, value);
  }

  setModuleSourceObject(source: unknown) {
    this.#sourceObject = source;
  }

  getModuleSourceObject() {
    if (this.#sourceObject === undefined) {
      throw codedError(SyntaxError, 'ERR_SOURCE_PHASE_NOT_DEFINED', `Source phase import object is not defined for module '${this.url}'`);
    }
    return this.#sourceObject;
  }

  createCachedData() {
    return environment.requireBuiltin('buffer').Buffer.alloc(0);
  }

  getNamespace() {
    this.#mustBeLinked();
    return this.#module.namespace;
  }

  getStatus() {
    return this.#module.status;
  }

  getError() {
    return this.#module.error;
  }

  get hasAsyncGraph() {
    this.#mustBeLinked();
    return this.#module.isAsync();
  }

  #mustBeLinked() {
    if (this.#module.status < Status.Instantiated) {
      throw codedError(Error, 'ERR_MODULE_NOT_INSTANTIATED', 'Module is not instantiated');
    }
  }
}

function compile(url: string, code: string, id: symbol, wrap: object): SourceModule {
  try {
    return new SourceModule(url, code, id, wrap);
  } catch (error) {
    const failure = error instanceof SyntaxError ? cleanMessage(error, code, url) : error;
    throw failure;
  }
}

/** acorn puts the place into the message, and Node shows it in a line above. */
function cleanMessage(error: SyntaxError, code: string, url: string): SyntaxError {
  const { message } = error;
  const failure = 'loc' in error ? new SyntaxError(message.replace(/ \(\d+:\d+\)$/, '')) : error;
  appendLine(failure, findSyntaxError(code, url, true));
  return failure;
}

export const makeModuleWrap = () => ({
  ModuleWrap,
  setImportModuleDynamicallyCallback: setImportCallback,
  setInitializeImportMetaObjectCallback: setMetaCallback,
  createRequiredModuleFacade: (wrap: ModuleWrap) => makeFacade(ModuleWrap.recordOf(wrap)),
  // The engine does not tell whether a promise is rejected. Whoever asks gets the error a little later.
  throwIfPromiseRejected() {},
  ...description.bindings.module_wrap,
});
