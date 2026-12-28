// Stack traces, and the code that they are about.
//
// All code of a program goes through `eval`, because there is nothing else in a worker that may not load anything.
// So V8 thinks of it as evaluated, and says so in stack traces. This puts right what it says.
//
// V8 asks the `prepareStackTrace` of its own `Error` to describe an error, and that one is ours: Node's C++ has such
// a hook as well. Programs get another `Error`, which makes the same objects and belongs to the same classes. What
// they assign to its `prepareStackTrace` gets there through Node's own `prepareStackTraceCallback`.

import { evaluate } from './natives.ts';
import type { Shifts } from './transform.ts';

const EngineError = Error;
const { construct, defineProperty } = Reflect;
/** The frames of this worker's script. In Node these functions are written in C++, and nobody sees them. */
const OURS = new EngineError().stack!.match(/\(?((?:https?|file|data|blob):[^\s)]*?):\d+:\d+\)?/)?.[1];

type Prepare = (global: unknown, error: unknown, trace: unknown[]) => unknown;
let prepare: Prepare | undefined;
export const setPrepare = (callback: Prepare): void => void (prepare = callback);

/** A text that was evaluated. */
interface Script {
  file: string;
  /** How long the text in front of the code is, on its first line. */
  offset: number;
  /** What else has moved, see transform.ts. */
  shifts?: Shifts;
}
const scripts = new Map<string, Script>();

/** The column in the program's own text. */
function originalColumn(column: number, line: number, { offset, shifts }: Script): number {
  const own = line === 1 ? column - offset : column;
  let moved = 0;
  for (const [end, by] of shifts?.get(line) ?? []) if (own > end) moved += by;
  return own - moved;
}

interface Frame {
  getThis(): unknown;
  getTypeName(): string | null;
  getFunction(): unknown;
  getFunctionName(): string | null;
  getMethodName(): string | null;
  getFileName(): string | undefined;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  getEvalOrigin(): string | undefined;
  getScriptNameOrSourceURL(): string | undefined;
  getScriptHash?(): string;
  getEnclosingLineNumber?(): number;
  getEnclosingColumnNumber?(): number;
  getPosition?(): number;
  getPromiseIndex(): number | null;
  isNative(): boolean;
  isToplevel(): boolean;
  isEval(): boolean;
  isConstructor(): boolean;
  isAsync(): boolean;
  isPromiseAll(): boolean;
  toString(): string;
}

/** A place in a program, as Node would describe it. */
class CallSite implements Frame {
  readonly #frame: Frame;
  readonly #script: Script;

  constructor(frame: Frame, script: Script) {
    this.#frame = frame;
    this.#script = script;
  }

  getThis() { return this.#frame.getThis(); }
  getTypeName() { return this.#frame.getTypeName(); }
  getFunction() { return this.#frame.getFunction(); }
  getFunctionName() {
    const name = this.#frame.getFunctionName();
    return name === 'eval' ? null : name;
  }
  getMethodName() { return this.#frame.getMethodName(); }
  getFileName() { return this.#script.file; }
  getLineNumber() { return this.#frame.getLineNumber(); }
  getColumnNumber() {
    const column = this.#frame.getColumnNumber();
    return column === null ? null : originalColumn(column, this.#frame.getLineNumber() ?? 0, this.#script);
  }
  getEvalOrigin() { return undefined; }
  getScriptNameOrSourceURL() { return this.#script.file; }
  getScriptHash() { return this.#frame.getScriptHash?.() ?? ''; }
  getEnclosingLineNumber() { return this.#frame.getEnclosingLineNumber?.() ?? 0; }
  getEnclosingColumnNumber() { return this.#frame.getEnclosingColumnNumber?.() ?? 0; }
  getPosition() { return Math.max((this.#frame.getPosition?.() ?? 0) - this.#script.offset, 0); }
  getPromiseIndex() { return this.#frame.getPromiseIndex(); }
  isNative() { return false; }
  isToplevel() { return this.#frame.isToplevel(); }
  isEval() { return false; }
  isConstructor() { return this.#frame.isConstructor(); }
  isAsync() { return this.#frame.isAsync(); }
  isPromiseAll() { return this.#frame.isPromiseAll(); }

  toString(): string {
    const place = `${this.#script.file}:${this.getLineNumber()}:${this.getColumnNumber()}`;
    const text = this.#frame.toString();
    if (!text.endsWith(')')) return `${text.startsWith('async ') ? 'async ' : ''}${place}`;
    const name = text.slice(0, text.lastIndexOf(` (${this.#frame.getScriptNameOrSourceURL()}:`));
    // What V8 calls a function without a name in evaluated code.
    if (name === 'eval') return place;
    if (name === 'async eval') return `async ${place}`;
    const method = /^(.*\b)eval \[as (.*)\]$/.exec(name);
    return `${method ? method[1]! + method[2]! : name.replace(/((?:^new |\.))eval$/, '$1<anonymous>')} (${place})`;
  }
}

const describe = (frame: Frame): unknown => {
  const script = frame.isEval() ? scripts.get(frame.getScriptNameOrSourceURL() ?? '') : undefined;
  return script ? new CallSite(frame, script) : frame;
};

const isForeign = (frame: Frame): boolean => frame.getScriptNameOrSourceURL() !== OURS;

/** The frames of errors whose stack trace somebody has asked for. */
const traces = new WeakMap<object, Frame[]>();

function prepareForEngine(error: unknown, trace: Frame[]): unknown {
  const frames = trace.filter(isForeign).map(describe) as Frame[];
  if (typeof error === 'object' && error !== null) traces.set(error, frames);
  if (prepare) return prepare(globalThis, error, frames);
  return [String(error), ...frames].join('\n    at ');
}

/** The frames of an error. */
export function framesOf(error: unknown): Frame[] | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  // The engine describes them as soon as somebody reads this.
  if (!traces.has(error)) void (error as Error).stack;
  return traces.get(error);
}

/** The frames above `skip`, or all. For what Node's C++ finds out about its callers. */
export function framesAbove(skip: Function, count: number): Frame[] {
  const limit = EngineError.stackTraceLimit;
  const holder: { stack?: unknown } = {};
  const before = prepare;
  EngineError.stackTraceLimit = count;
  prepare = (_global, _error, frames) => frames;
  try {
    EngineError.captureStackTrace(holder, skip);
    return holder.stack as Frame[];
  } finally {
    prepare = before;
    EngineError.stackTraceLimit = limit;
  }
}

/** Makes an error of our own whose trace has as many frames of the program as any other one. */
export function withOwnFrames<T>(make: () => T): T {
  const limit = EngineError.stackTraceLimit;
  EngineError.stackTraceLimit = limit ? limit + 5 : 0;
  try {
    return make();
  } finally {
    EngineError.stackTraceLimit = limit;
  }
}

/** Puts another `Error` in the place of the engine's. */
export function replaceError(): void {
  defineProperty(EngineError, 'prepareStackTrace', { value: prepareForEngine });
  const { captureStackTrace } = EngineError;
  // The engine leaves out all frames down to `new.target`.
  const Replacement = function (this: unknown, ..._args: unknown[]) {
    return construct(EngineError, arguments, new.target ?? Replacement);
  } as unknown as ErrorConstructor;
  // esbuild gives the function a shorter name.
  defineProperty(Replacement, 'name', { value: 'Error', configurable: true });
  defineProperty(Replacement, 'length', { value: 1, configurable: true });
  defineProperty(Replacement, 'prototype', { value: EngineError.prototype, writable: false });
  defineProperty(EngineError.prototype, 'constructor', { value: Replacement, writable: true, configurable: true });
  defineProperty(Replacement, 'captureStackTrace', { value: captureStackTrace, writable: true, configurable: true });
  const { isError } = EngineError as unknown as { isError?: unknown };
  if (isError) defineProperty(Replacement, 'isError', { value: isError, writable: true, configurable: true });
  defineProperty(Replacement, 'stackTraceLimit', {
    get: () => EngineError.stackTraceLimit,
    set(value) {
      EngineError.stackTraceLimit = value;
    },
    enumerable: true,
    configurable: true,
  });
  for (const Kind of [AggregateError, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError,
    WebAssembly.CompileError, WebAssembly.LinkError, WebAssembly.RuntimeError]) {
    Object.setPrototypeOf(Kind, Replacement);
  }
  defineProperty(globalThis, 'Error', { value: Replacement, writable: true, configurable: true });
}

/** V8 only takes a name without spaces and quotes. */
const nameFor = (file: string): string => (/[\s'"]/.test(file) ? encodeURI(file).replaceAll("'", '%27') : file);

/** Code that is in no file, for the line that an uncaught error shows. */
const sources = new Map<string, string>();
export const sourceOf = (name: string): string | undefined => sources.get(name);
const remember = (name: string, code: string): void => {
  if (!name.startsWith('/') && !name.startsWith('file:') && !name.startsWith('node:')) sources.set(name, code);
};

/** The names of the arguments that a CommonJS module gets. */
export const MODULE = ['exports', 'require', 'module', '__filename', '__dirname'];

/** Only a script may begin with the name of its interpreter, and these are none any more. */
const withoutInterpreter = (code: string): string => (code.startsWith('#!') ? `//${code.slice(2)}` : code);

/**
 * Compiles a function with this code as its body. `around` are values that only this code sees, by their names.
 */
export function compileFunction(code: string, file: string, params: string[], around: Record<string, unknown> = {}, shifts?: Shifts): Function {
  const names = Object.keys(around);
  const inner = `(function (${params.join(', ')}) {`;
  const head = names.length ? `(function (${names.join(', ')}) { return ${inner}` : inner;
  const name = nameFor(file);
  scripts.set(name, { file, offset: head.length, shifts });
  remember(file, code);
  const text = `${head}${withoutInterpreter(code)}\n})${names.length ? ' })' : ''}\n//# sourceURL=${name}`;
  return names.length ? evaluate(text)(...Object.values(around)) : evaluate(text);
}

export interface ModuleOptions {
  kind: 'function' | 'function*' | 'async function';
  params: string[];
  /** Code in front of that of the module. */
  prologue: string;
  shifts?: Shifts;
}

/** Compiles a function that is an ES module, see modules.ts. */
export function compileModule(code: string, url: string, { kind, params, prologue, shifts }: ModuleOptions): (...values: unknown[]) => unknown {
  const head = `(${kind} (${params.join(',')}) {${prologue}`;
  const name = nameFor(url);
  scripts.set(name, { file: url, offset: head.length, shifts });
  return evaluate(`${head}${withoutInterpreter(code)}\n})\n//# sourceURL=${name}`);
}

/** Runs code in the global scope, and returns what its last statement does. */
export function runScript(code: string, file: string, shifts?: Shifts): unknown {
  const name = nameFor(file);
  scripts.set(name, { file, offset: 0, shifts });
  remember(file, code);
  return evaluate(`${withoutInterpreter(code)}\n//# sourceURL=${name}`);
}

/** Code after `head`, as a text to evaluate that has this name in stack traces. `head` is not a part of the program. */
export function nameScript(head: string, code: string, file: string): string {
  const name = nameFor(file);
  scripts.set(name, { file, offset: head.length });
  remember(file, code);
  return `${head}${withoutInterpreter(code)}\n//# sourceURL=${name}`;
}
