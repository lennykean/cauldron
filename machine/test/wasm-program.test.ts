// Compiling a program file that a stranger made: it must not hang or read past the end.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProgram, START_FUNCTION } from '../src/wasm-program.ts';
import { exitWith, wasmProgram } from './modules.ts';

/** The eight-byte wasm header, then whatever bytes follow. */
const wasm = (...tail: number[]): Uint8Array<ArrayBuffer> =>
  new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...tail]);

test('a file that ends inside a number is refused, not looped on', () => {
  // The import section, with a length whose last byte is missing. Without a guard
  // in compileProgram, reading past the end here never returns.
  assert.throws(() => compileProgram(wasm(2, 0x80)), /in the middle of something/);
  // The same for the count of imports.
  assert.throws(() => compileProgram(wasm(2, 0x81, 0x80)), /in the middle of something/);
  // A section that is longer than the file.
  assert.throws(() => compileProgram(wasm(2, 0x7f, 1)), /in the middle of something/);
});

test('a file without an import of its memory is refused', () => {
  assert.throws(() => compileProgram(wasm()), /does not import its memory/);
});

test('creating an instance does not run the start function', () => {
  const { module, pages } = compileProgram(wasmProgram({ start: exitWith(3), main: exitWith(4) }));
  assert.equal(pages, 1);
  const calls: number[] = [];
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 49_152, shared: true });
  const { exports } = new WebAssembly.Instance(module, { env: { memory }, wosix_1: { exit: (status: number) => calls.push(status) } });
  assert.deepEqual(calls, []);
  (exports[START_FUNCTION] as () => void)();
  (exports._start as () => void)();
  assert.deepEqual(calls, [3, 4]);
});
