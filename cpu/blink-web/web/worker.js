// One guest process. The page starts a worker for every program it runs, the way
// Cauldron would: the compiled wasm module and the image's files are shared,
// the memory is not.
import { start } from './start.js';

const MAX_OUTPUT = 1 << 20;

self.onmessage = async ({ data: job }) => {
  const received = performance.timeOrigin + performance.now();
  const out = [], err = [];
  // A program that never stops printing must not fill the memory.
  const collect = (list) => (c) => { if (list.length < MAX_OUTPUT) list.push(c); };
  const text = (codes) => new TextDecoder().decode(Uint8Array.from(codes, (c) => c & 255));
  try {
    const { default: createBlink } = await import(`./dist/${job.build}.mjs`);
    const result = await start(createBlink, {
      ...job,
      images: job.images.map((b) => new Uint8Array(b)),
      files: Object.fromEntries(Object.entries(job.files).map(([p, b]) => [p, new Uint8Array(b)])),
      stdout: collect(out),
      stderr: collect(err),
    });
    result.ms.worker = received - job.sent;
    self.postMessage({ ...result, stdout: text(out), stderr: text(err) });
  } catch (e) {
    self.postMessage({ exit: 'failed: ' + (e?.stack ?? e), stdout: text(out), stderr: text(err), ms: {}, memoryMB: 0 });
  }
};
