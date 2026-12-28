// `internalBinding('contextify')`: scripts and functions from texts. node_contextify.cc.

import '../contexts.ts';
import { description, environment, privateSymbols, symbols } from '../environment.ts';
import { replaceImports, IMPORT, makeImport } from '../imports.ts';
import { compileFunction, MODULE, runScript } from '../stacks.ts';
import { findSyntaxError, isValidModule } from '../syntax.ts';
import type { Shifts } from '../transform.ts';
import { followContexts } from '../waiting.ts';
import { decorate, placeOf } from './errors.ts';

const idSymbol = privateSymbols.host_defined_option_symbol!;

/** What the last comment of this kind says, such as the place of the source map. */
export function comment(code: string, name: string): string | undefined {
  const at = code.lastIndexOf(`${name}=`);
  if (at < 4) return undefined;
  const line = /^(\S+)[^\S\n]*(?:\n|$)/.exec(code.slice(at + name.length + 1, at + name.length + 4096).split('\n', 1)[0]!);
  const isComment = /\/[/*][#@]\s*$/.test(code.slice(Math.max(at - 8, 0), at));
  if (!isComment) return undefined;
  // Source maps can be a part of the comment, and then they are long.
  const end = code.slice(at).search(/[\s'"]/);
  return line ? code.slice(at + name.length + 1, end < 0 ? undefined : at + end) : undefined;
}

const describe = (code: string) => ({
  sourceMapURL: comment(code, 'sourceMappingURL'),
  sourceURL: comment(code, 'sourceURL'),
});

/** Adds the line with the error to an error of syntax. */
function explain(error: unknown, code: string, file: string): unknown {
  if (error instanceof SyntaxError) decorate(error, findSyntaxError(code, file, false));
  return error;
}

/** `import()` in code from `vm.Script` and `node -e`, which has no scope of its own. */
const scriptImports = new Map<string, ReturnType<typeof makeImport>>();
let lastImport: ReturnType<typeof makeImport> | undefined;

function defineScriptImport(): void {
  Object.defineProperty(globalThis, IMPORT, {
    configurable: true,
    enumerable: false,
    get: () => lastImport,
  });
}

/** `vm.Script`. The browser compiles code only to run it, so this happens each time. */
class ContextifyScript {
  declare sourceMapURL: string | undefined;
  declare sourceURL: string | undefined;
  declare cachedDataRejected?: boolean;
  #code: string;
  #shifts: Shifts | undefined;
  #file: string;
  #import: ReturnType<typeof makeImport>;

  constructor(
    code: string, file: string, _line = 0, _column = 0, cachedData?: ArrayBufferView, _produce = false, _context?: object,
    id: symbol = symbols.vm_dynamic_import_no_callback!,
  ) {
    ({ code: this.#code, shifts: this.#shifts } = followContexts(replaceImports(code)));
    this.#file = file;
    this.#import = makeImport(id, file);
    const problem = checkSyntax(this.#code, file);
    if (problem) throw explain(problem, code, file);
    Object.defineProperty(this, idSymbol, { value: id, configurable: true });
    if (cachedData) this.cachedDataRejected = true;
    Object.assign(this, describe(code));
  }

  runInContext(
    context: object | null, _timeout: number, isDecorated: boolean, _breakOnSigint: boolean, _breakOnFirstLine: boolean,
  ): unknown {
    if (context) return environment.runInContext(context, this.#code, this.#file);
    if (this.#code.includes(IMPORT)) {
      if (!scriptImports.size) defineScriptImport();
      scriptImports.set(this.#file, this.#import);
      lastImport = this.#import;
    }
    try {
      return runScript(this.#code, this.#file, this.#shifts);
    } catch (error) {
      if (isDecorated) decorate(error, placeOf(error));
      throw error;
    }
  }

  createCachedData(): Uint8Array {
    return environment.requireBuiltin('buffer').Buffer.alloc(0);
  }
}

/** Compiles a script without running it. Returns what is wrong, or nothing. */
function checkSyntax(code: string, file: string): unknown {
  try {
    // As the body of a function that nobody calls. Only `return` and `await` mean something else there.
    compileFunction(code, file, []);
    return undefined;
  } catch (error) {
    return error;
  }
}

function compile(
  code: string, file: string, _line: number, _column: number, cachedData: unknown, _produce: boolean,
  context: object | undefined, _extensions: object[] | undefined, params: string[] | undefined, id: symbol,
): object {
  if (context) return environment.compileInContext(context, code, file, params ?? []);
  const replaced = replaceImports(code);
  const { code: text, shifts } = followContexts(replaced);
  const around = replaced === code ? {} : { [IMPORT]: makeImport(id, file) };
  try {
    return {
      function: compileFunction(text, file, params ?? [], around, shifts),
      ...describe(code),
      ...(cachedData ? { cachedDataRejected: true } : {}),
    };
  } catch (error) {
    throw explain(error, code, file);
  }
}

/** Messages for code that can only be a module. */
const ONLY_IN_MODULES = [
  'Cannot use import statement outside a module', "Unexpected token 'export'", "Cannot use 'import.meta' outside a module",
];
/** Messages for code that may be a module. */
const MAYBE_MODULE = [
  "Identifier 'module' has already been declared", "Identifier 'exports' has already been declared",
  "Identifier 'require' has already been declared", "Identifier '__filename' has already been declared",
  "Identifier '__dirname' has already been declared",
  'await is only valid in async functions and the top level bodies of modules',
  'missing ) after argument list', 'Unexpected',
];

function mayBeModule(error: unknown, code: string): boolean {
  const message = String((error as Error)?.message);
  if (ONLY_IN_MODULES.some((text) => message.includes(text))) return true;
  return MAYBE_MODULE.some((text) => message.includes(text)) && isValidModule(code);
}

const defaultImport = symbols.vm_dynamic_import_default_internal!;

function compileForLoader(code: string, file: string, _isSea: boolean, detectsModules: boolean): object {
  const replaced = replaceImports(code);
  const { code: text, shifts } = followContexts(replaced);
  const around = replaced === code ? {} : { [IMPORT]: makeImport(defaultImport, file) };
  try {
    return {
      cachedDataRejected: false,
      ...describe(code),
      canParseAsESM: false,
      function: compileFunction(text, file, MODULE, around, shifts),
    };
  } catch (error) {
    const explained = explain(error, code, file);
    if (!mayBeModule(error, code)) throw explained;
    if (!detectsModules) {
      warn(file);
      throw explained;
    }
    return { cachedDataRejected: false, sourceMapURL: undefined, canParseAsESM: true, function: undefined };
  }
}

let hasWarned = false;
function warn(file: string): void {
  if (hasWarned) return;
  hasWarned = true;
  environment.process.emitWarning(`Failed to load the ES module: ${file}. Make sure to set "type": "module" in the nearest `
    + 'package.json file or use the .mjs extension.');
}

function containsModuleSyntax(code: string, file: string, _resource?: string, cjsVar?: boolean): boolean {
  try {
    compileFunction(replaceImports(code), file, cjsVar === false ? [] : MODULE, { [IMPORT]: undefined });
    return false;
  } catch (error) {
    return mayBeModule(error, code);
  }
}

export const makeContextify = () => ({
  ContextifyScript,
  compileFunction: compile,
  compileFunctionForCJSLoader: compileForLoader,
  containsModuleSyntax,
  makeContext: (...args: unknown[]) => environment.makeContext(...args),
  // Ctrl+C reaches a script only when it returns to the loop.
  startSigintWatchdog() {},
  stopSigintWatchdog: () => false,
  watchdogHasPendingSigint: () => false,
  measureMemory: () => Promise.reject(new Error('The browser does not tell how much memory a context uses')),
  constants: description.contextify,
});

