// Adds stack saving with Binaryen's Asyncify. Works in Node and in Chrome.

/**
 * @param binaryen the binaryen module
 * @param {object} options
 * @param {string[]} options.imports calls during which the stack can be saved, as `module.name`
 * @param {string[]} [options.onlyFunctions] limit it to these functions
 * @param {number} [options.optimize] optimization level, 0 to 3
 * @param {boolean} [options.wholeModule] also run Binaryen's normal optimizations on everything
 */
export function addStackSaving(binaryen, wasm, { imports, onlyFunctions, optimize = 2, wholeModule = true }) {
  const { Features: F } = binaryen;
  const features = F.Atomics | F.MutableGlobals | F.NontrappingFPToInt | F.SIMD128 | F.BulkMemory
    | F.BulkMemoryOpt | F.SignExt | F.ExceptionHandling | F.ReferenceTypes | F.Multivalue
    | F.ExtendedConst | F.MultiMemory | F.CallIndirectOverlong;
  binaryen.setOptimizeLevel(optimize);
  binaryen.setShrinkLevel(0);
  binaryen.setDebugInfo(false);
  binaryen.setPassArgument('asyncify-memory', 'cauldron.kernel_memory');
  binaryen.setPassArgument('asyncify-imports', imports?.join(',') ?? null);
  binaryen.setPassArgument('asyncify-onlylist', onlyFunctions?.join(',') ?? null);
  const module = binaryen.readBinary(wasm, features);
  try {
    if (imports) module.runPasses(['asyncify']);
    if (wholeModule && optimize > 0) module.optimize();
    return module.emitBinary();
  } finally {
    module.dispose();
  }
}
