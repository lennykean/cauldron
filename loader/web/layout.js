// Shared memory layout for the stand-in kernel (kernel.js and process-worker.js).
// Kernel state lives in kernelMemory (never given to wasm programs).
// Check-in flags live in flagsMemory (a separate 1-page shared memory).
export const PAGE = 65536;
export const KERNEL_PAGES = 2;
export const BLOCK = 64; // bytes per process in kernelMemory (16 int32 words)
export const MAX_PID = 1000;

// Global words in block 0 of kernelMemory
export const NEXT_PID = 0;

// Per-process words in blockWords(kernelMemory, pid)
export const SIGNALS = 0;
export const STOP = 1;
export const SAVE = 2;
export const WAIT = 3;
export const CHILD_PID = 4;
export const CHILD_CODE = 5;

export const blockWords = (memory, pid) => new Int32Array(memory.buffer, pid * BLOCK, BLOCK / 4);
export const flagOffset = (pid) => pid * 64; // one cache line per process in flagsMemory

export const readMeta = (module) => {
  const [section] = WebAssembly.Module.customSections(module, 'cauldron');
  return section && JSON.parse(new TextDecoder().decode(section));
};
