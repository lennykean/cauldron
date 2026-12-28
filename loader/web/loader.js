// The loader as it runs in the browser: it takes a compiled program that knows
// nothing about any of this, and returns a module that the kernel can control.
// Uses only build/loader.wasm (our Rust library) with no Binaryen dependency.
import { changeProgram } from './library.js';

const bytes = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

let library;

/**
 * @param {string} url
 * @param {object} [options]
 * @param {string} [options.checks] options for the loader (e.g. 'entry=cycles,loops=all')
 * @param {'auto' | 'never' | 'fork' | 'calls' | 'anywhere'} [options.save] when the stack can be
 *   saved. 'auto' means at fork (only programs that import wosix_1.fork get stack saving).
 */
export async function load(url, { checks = '', save = 'auto' } = {}) {
  library ??= await WebAssembly.compile(await bytes('/build/loader.wasm'));
  const original = await bytes(url);
  const saveOption = save === 'auto' ? 'fork' : save;
  const options = [checks, `save=${saveOption}`, 'names=strip'].filter(Boolean).join(',');
  const start = performance.now();
  const { wasm, report } = changeProgram(library, original, options);
  const ms = performance.now() - start;
  return {
    module: await WebAssembly.compile(wasm),
    report,
    save: report.meta.savesStack ? saveOption : 'never',
    times: { load: ms },
    bytesIn: original.length,
    bytesOut: wasm.length,
  };
}
