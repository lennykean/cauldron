// Contexts of the module `vm`: code with an object of its own as its global scope.
//
// A worker has only one global scope, and there is no way to make another one in it. So the code runs inside `with`,
// which looks for every name in the object first. What the code declares ends up there as well. The differences to a
// true context: `Array` and all the others are the same ones as outside, `Function('return this')()` gives the
// global object of the worker, strict code can set a name that nobody has declared, and nothing keeps hostile code inside. Node says that `vm` is no wall either.

import { environment, privateSymbols } from './environment.ts';
import { evaluate } from './natives.ts';
import { nameScript } from './stacks.ts';
import { declarations } from './syntax.ts';

/** A name that a script has declared with `let`, `const` or `class`: no property, but other scripts see it. */
interface Variable {
  read: () => unknown;
  write: (value: unknown) => void;
}

interface Context {
  /** `globalThis` for the code. */
  self: object;
  /** What `with` looks into. */
  scope: object;
  variables: Map<string, Variable>;
  /** Names that the code only asks about with `typeof`. Reading them is no error. */
  asked: Set<string>;
  /** While this name is looked up, the object does not have it. */
  hidden: string | undefined;
}

const contexts = new WeakMap<object, Context>();
const contextSymbol = privateSymbols.contextify_context_private_symbol!;

/** What every global scope has, by the language itself. */
const LANGUAGE = new Set(Object.getOwnPropertyNames(globalThis).filter((name) =>
  /^(?:Infinity|NaN|undefined|eval|isFinite|isNaN|parse(?:Float|Int)|(?:de|en)codeURI(?:Component)?|(?:un)?escape|Object|Function|Array|Number|Boolean|String|Symbol|Date|Promise|RegExp|(?:\w+)?Error|JSON|Math|Intl|ArrayBuffer|SharedArrayBuffer|Atomics|\w+(?:8|16|32|64)(?:Clamped)?Array|DataView|(?:Weak)?(?:Map|Set)|WeakRef|BigInt|Proxy|Reflect|FinalizationRegistry|Iterator|WebAssembly|Temporal|(?:Async)?DisposableStack)$/.test(name)));

/** The two arguments of the function around the code. Only that function sees them. */
const [SCOPE, CODE, DECLARE] = ['__cauldronScope', '__cauldronCode', '__cauldronDeclare'];

const languageValue = (name: PropertyKey): unknown => (globalThis as Record<PropertyKey, unknown>)[name];
const isOfLanguage = (name: PropertyKey): boolean => typeof name === 'string' && LANGUAGE.has(name);

function makeSelf(object: object): object {
  const self: object = new Proxy(object, {
    has: (_, name) => name in object || name === 'globalThis' || isOfLanguage(name),
    get: (_, name) => (name in object ? Reflect.get(object, name) : name === 'globalThis' ? self : isOfLanguage(name) ? languageValue(name) : undefined),
    set: (_, name, value) => Reflect.set(object, name, value),
    getOwnPropertyDescriptor(_, name) {
      const own = Reflect.getOwnPropertyDescriptor(object, name);
      if (own || !(name === 'globalThis' || isOfLanguage(name)) || !Object.isExtensible(object)) return own;
      return { value: name === 'globalThis' ? self : languageValue(name), writable: true, enumerable: false, configurable: true };
    },
  });
  return self;
}

function makeScope(object: object, context: Context): object {
  const isOwnName = (name: PropertyKey): boolean => name === SCOPE || name === CODE || name === DECLARE || name === context.hidden;
  return new Proxy(Object.create(null) as object, {
    has: (_, name) => typeof name === 'string' && !isOwnName(name),
    get(_, name) {
      if (typeof name === 'symbol') return undefined;
      const variable = context.variables.get(name);
      if (variable) return variable.read();
      if (name in context.self) return (context.self as Record<string, unknown>)[name];
      if (context.asked.has(name)) return undefined;
      throw new ReferenceError(`${name} is not defined`);
    },
    set(_, name, value) {
      const variable = context.variables.get(name as string);
      if (variable) variable.write(value);
      else Reflect.set(object, name, value);
      return true;
    },
    deleteProperty: (_, name) => Reflect.deleteProperty(object, name),
  });
}

/** Makes a global scope of an object. Without one, the caller gets the global scope itself. */
function makeContext(given: object | symbol): object | undefined {
  const object = typeof given === 'symbol' ? {} : given;
  const context: Context = { self: makeSelf(object), scope: object, variables: new Map(), asked: new Set(), hidden: undefined };
  context.scope = makeScope(object, context);
  const result = typeof given === 'symbol' ? context.self : object;
  contexts.set(result, context);
  (result as Record<symbol, unknown>)[contextSymbol] = result;
  return result;
}

const contextOf = (object: object): Context => {
  const context = contexts.get(object);
  if (!context) throw new TypeError('This object is no context');
  return context;
};

function noteQuestions(context: Context, code: string): void {
  for (const [, name] of code.matchAll(/\btypeof\s*\(?\s*([\p{ID_Start}$_][\p{ID_Continue}$]*)/gu)) context.asked.add(name!);
}

/** `vm.Script.runInContext`. */
function runInContext(object: object, code: string, file: string): unknown {
  const context = contextOf(object);
  noteQuestions(context, code);
  const { functions, variables, isStrict } = declarations(code);
  // The function around the code has its functions, and `with` hides them. Those with `let` and so on are only visible
  // inside. So the first thing that the code does is to hand all of them out.
  const shared = [...variables].filter((name) => !isStrict || !functions.has(name));
  const handOut = functions.size || shared.length
    ? `${DECLARE}({${[...functions].map((name) => `${name}:()=>${name}`).join()}},{${shared.map((name) => `${name}:[()=>${name},$=>{${name}=$}]`).join()}});` : '';
  const declare = (declared: Record<string, () => unknown>, own: Record<string, [Variable['read'], Variable['write']]>) => {
    for (const [name, read] of Object.entries(declared)) {
      context.hidden = isStrict ? undefined : name;
      Reflect.set(object, name, read());
    }
    context.hidden = undefined;
    for (const [name, [read, write]] of Object.entries(own)) context.variables.set(name, { read, write });
  };
  const head = `${isStrict ? '"use strict";' : ''}${handOut}`;
  const text = nameScript(head, code, file);
  const run = evaluate(`(function (${SCOPE}, ${DECLARE}, ${CODE}) { with (${SCOPE}) { return eval(${CODE}); } })`);
  return run.call(context.self, context.scope, declare, text);
}

/** `vm.compileFunction` with a context. */
function compileInContext(object: object, code: string, file: string, params: readonly string[]): object {
  const context = contextOf(object);
  noteQuestions(context, code);
  const head = `(function (${SCOPE}) { with (${SCOPE}) { return (function (${params.join(', ')}) {`;
  const make = evaluate(nameScript(head, `${code}\n}); } })`, file));
  return { function: make(context.scope), sourceMapURL: undefined, sourceURL: undefined };
}

Object.assign(environment, { makeContext, runInContext, compileInContext });
