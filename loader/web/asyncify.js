// Adds stack saving with Binaryen's Asyncify. Only for comparison with our own.

/**
 * @param binaryen the binaryen module
 * @param {string[]} imports calls during which the stack can be saved, as `module.name`
 * @param {number[]} functions the functions that need it, from the library's report
 */
export function asyncify(binaryen, wasm, { imports, functions, wholeModule = true }) {
  const { Features: F } = binaryen;
  const features = F.Atomics | F.MutableGlobals | F.NontrappingFPToInt | F.SIMD128 | F.BulkMemory
    | F.BulkMemoryOpt | F.SignExt | F.ExceptionHandling | F.ReferenceTypes | F.Multivalue
    | F.ExtendedConst | F.MultiMemory | F.CallIndirectOverlong;
  binaryen.setOptimizeLevel(2);
  binaryen.setShrinkLevel(0);
  binaryen.setDebugInfo(false);
  binaryen.setPassArgument('asyncify-memory', 'cauldron.stack_memory');
  binaryen.setPassArgument('asyncify-imports', imports?.join(',') ?? null);
  binaryen.setPassArgument('asyncify-onlylist', functions?.map((index) => `f${index}`).join(',') ?? null);
  const module = binaryen.readBinary(wasm, features);
  try {
    if (imports) module.runPasses(['asyncify']);
    if (wholeModule) module.optimize();
    return module.emitBinary();
  } finally {
    module.dispose();
  }
}
