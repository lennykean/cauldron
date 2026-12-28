// Builds one variant in its own process. See variants.mjs.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asyncify, changeProgram, read, root } from './loader.mjs';

const { id, program, variant, previous } = JSON.parse(process.argv[2]);
let wasm = read('build', 'programs', `${program}.wasm`);
let result = {};
let binaryen = variant.optimize ? {} : null;
if (variant.options !== undefined) {
  const { report, ...changed } = changeProgram(
    wasm, `${variant.options},names=${variant.asyncify ? 'index' : 'strip'}${variant.asyncify ? ',saver=asyncify' : ''}`);
  wasm = changed.wasm;
  if (variant.asyncify) {
    // Only what can be on a saved stack is optimized. That is much faster, and
    // the result runs as fast.
    if (report.asyncify.length) binaryen = { imports: variant.asyncify, functions: report.asyncify, wholeModule: false };
    else wasm = changeProgram(wasm = read('build', 'programs', `${program}.wasm`), 'names=strip').wasm;
  }
  result = { functions: report.functions, checks: report.checks, stack: report.stack };
}
// Binaryen is slow. Skip it if it would get the same input as last time.
const input = createHash('sha256').update(wasm).update(JSON.stringify(binaryen))
  .update(read('web', 'asyncify.js')).digest('hex');
if (previous?.input === input) {
  result = { ...previous, ...result, unchanged: true };
} else {
  if (binaryen) {
    const start = performance.now();
    wasm = await asyncify(wasm, binaryen);
    result.binaryenMs = performance.now() - start;
  }
  Object.assign(result, { input, bytes: wasm.length });
  writeFileSync(join(root, 'build', 'variants', `${id}.wasm`), wasm);
}
console.log(JSON.stringify(result));
