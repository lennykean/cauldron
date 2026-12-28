// `process.env`: the variables of the process, which are always text. node_env_var.cc.

import { codedError } from './failures.ts';

const values: Record<string, string> = Object.create(null);

export const variable = (name: string): string | undefined => values[name];

export function setVariables(entries: string[]): void {
  for (const entry of entries) {
    const at = entry.indexOf('=');
    // The first one of several wins, as with `getenv`.
    if (at > 0 && !(entry.slice(0, at) in values)) values[entry.slice(0, at)] = entry.slice(at + 1);
  }
}

/** All of them, as a new program gets them. */
export const variablePairs = (): string[] => Object.entries(values).map(([name, value]) => `${name}=${value}`);

const refuse = (text: string) => codedError(TypeError, 'ERR_INVALID_OBJECT_DEFINE_PROPERTY', text);

/** Symbols cannot become text, and say so by themselves. */
const asText = (value: unknown): string => `${value as string}`;

const EngineProxy = Proxy;

export const makeEnv = (): object => new EngineProxy(Object.create(Object.prototype) as Record<PropertyKey, unknown>, {
  get: (target, name) => (typeof name === 'string' && name in values ? values[name] : Reflect.get(target, name)),
  has: (target, name) => (typeof name === 'string' && name in values) || Reflect.has(target, name),
  set(_target, name, value) {
    if (typeof name === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    if (name) values[name] = asText(value);
    return true;
  },
  deleteProperty(_target, name) {
    if (typeof name === 'string') delete values[name];
    return true;
  },
  ownKeys: () => Object.keys(values),
  getOwnPropertyDescriptor: (_target, name) => (typeof name === 'string' && name in values
    ? { value: values[name], writable: true, enumerable: true, configurable: true }
    : undefined),
  defineProperty(_target, name, descriptor) {
    if (descriptor.get || descriptor.set) {
      throw refuse("'process.env' does not accept an accessor(getter/setter) descriptor");
    }
    if (!('value' in descriptor)) return true;
    if (!descriptor.configurable || !descriptor.writable || !descriptor.enumerable) {
      throw refuse("'process.env' only accepts a configurable, writable, and enumerable data descriptor");
    }
    if (typeof name === 'string') values[name] = asText(descriptor.value);
    return true;
  },
}) as object;
