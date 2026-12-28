// Runs the loader library (Rust, compiled to wasm). Works in Node and in Chrome.

/** @param {WebAssembly.Module} library compiled build/loader.wasm */
export function changeProgram(library, wasm, options = '', imports = {}) {
  // A fresh instance every time: throwing it away frees all of its memory.
  const { exports } = new WebAssembly.Instance(library, imports);
  const text = new TextEncoder().encode(options);
  const input = exports.alloc(wasm.length);
  const optionsAt = exports.alloc(text.length);
  new Uint8Array(exports.memory.buffer).set(wasm, input);
  new Uint8Array(exports.memory.buffer).set(text, optionsAt);
  const result = exports.run(input, wasm.length, optionsAt, text.length) >>> 0;
  const [status, at, length, reportAt, reportLength] =
    new Uint32Array(exports.memory.buffer, result, 5);
  const bytes = new Uint8Array(exports.memory.buffer);
  const report = new TextDecoder().decode(bytes.slice(reportAt, reportAt + reportLength));
  if (status !== 0) throw new Error(report);
  return { wasm: bytes.slice(at, at + length), report: JSON.parse(report) };
}
