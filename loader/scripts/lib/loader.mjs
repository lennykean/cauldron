// The loader for Node.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { asyncify as runAsyncify } from '../../web/asyncify.js';
import { changeProgram as change } from '../../web/library.js';

export const root = resolve(import.meta.dirname, '../..');
export const read = (...path) => new Uint8Array(readFileSync(join(root, ...path)));

let library;
export function changeProgram(wasm, options) {
  library ??= new WebAssembly.Module(read('build', 'loader.wasm'));
  return change(library, wasm, options);
}

let binaryen;
export async function asyncify(wasm, options) {
  binaryen ??= (await import('binaryen')).default;
  return runAsyncify(binaryen, wasm, options);
}
