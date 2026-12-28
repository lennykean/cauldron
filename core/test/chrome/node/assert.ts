// The part of `node:assert/strict` that the client tests use, for a browser.

type Expected = RegExp | ((error: any) => unknown) | Record<string, unknown>;

function fail(message: string): never {
  throw new Error(message);
}

function show(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : value instanceof Error ? `${value.name}: ${value.message}` : (JSON.stringify(value) ?? String(value));
}

function isSame(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const [keys, others] = [Object.keys(a), Object.keys(b)];
  return keys.length === others.length && keys.every((key) => Object.hasOwn(b, key) && isSame((a as any)[key], (b as any)[key]));
}

function isExpected(error: any, expected: Expected): boolean {
  if (expected instanceof RegExp) return expected.test(String(error));
  if (typeof expected === 'function') {
    const isClass = expected.prototype instanceof Error || expected === Error;
    return isClass ? error instanceof expected : expected(error) === true;
  }
  return Object.entries(expected).every(([key, value]) => (value instanceof RegExp ? value.test(error[key]) : isSame(error[key], value)));
}

async function rejects(what: Promise<unknown> | (() => Promise<unknown>), expected?: Expected): Promise<void> {
  let error: unknown;
  try {
    await (typeof what === 'function' ? what() : what);
  } catch (reason) {
    error = reason;
    if (!expected || isExpected(error, expected)) return;
    throw new Error(`Another error than expected: ${show(error)}`, { cause: error });
  }
  fail('It did not fail');
}

export default {
  ok: (value: unknown, message = `${show(value)} is not true`) => void (value || fail(message)),
  equal: (a: unknown, b: unknown, message = '') => void (Object.is(a, b) || fail(`${message} ${show(a)} is not ${show(b)}`)),
  deepEqual: (a: unknown, b: unknown, message = '') => void (isSame(a, b) || fail(`${message} ${show(a)} is not ${show(b)}`)),
  match: (text: string, pattern: RegExp) => void (pattern.test(text) || fail(`${show(text)} does not match ${pattern}`)),
  rejects,
};
