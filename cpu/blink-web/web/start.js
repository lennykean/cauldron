// Starts one program in Blink and waits until it has exited. Used by the worker
// in the browser and by scripts/try-node.mjs.
import { unpack } from './tar.js';

// Emscripten has /dev/null, but not /dev/zero.
function addZeroDevice(FS) {
  const id = FS.makedev(1, 5);
  FS.registerDevice(id, {
    open() {},
    read(_, buffer, offset, length) { buffer.fill(0, offset, offset + length); return length; },
    write(_, buffer, offset, length) { return length; },
    llseek: () => 0,
  });
  FS.mkdev('/dev/zero', id);
}

export async function start(createBlink, { build, module, images = [], files = {}, env = {}, argv, flags = [], stdout, stderr }) {
  let exited;
  const exitCode = new Promise((resolve) => (exited = resolve));
  const t0 = performance.now();
  const blink = await createBlink({
    thisProgram: 'blink',
    // Without a module, Emscripten loads the wasm file itself.
    ...(module && {
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(module, imports).then((instance) => done(instance, module));
        return {};
      },
    }),
    stdin: () => null,
    ...(stdout && { stdout }),
    ...(stderr && { stderr }),
    preRun: (m) => Object.assign(m.ENV, env),
    onExit: exited,
    onAbort: (reason) => exited(`aborted ${reason ?? ''}`),
  });
  const t1 = performance.now();
  addZeroDevice(blink.FS);
  for (const image of images) unpack(blink.FS, image);
  for (const [path, bytes] of Object.entries(files)) {
    blink.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/');
    blink.FS.writeFile(path, bytes, { mode: 0o755 });
  }
  const t2 = performance.now();
  let exit;
  try {
    const code = blink.callMain([...flags, ...argv]);
    // These builds run the program on another thread and return at once.
    exit = /^(proxied|debug)/.test(build) ? await exitCode : code;
  } catch (e) {
    exit = e?.name === 'ExitStatus' ? e.status : String(e?.stack ?? e);
  }
  const t3 = performance.now();
  return {
    exit,
    ms: { instantiate: t1 - t0, files: t2 - t1, run: t3 - t2 },
    memoryMB: blink.HEAPU8.length / 2 ** 20,
    ...(blink.forks && { forks: { count: blink.forks.count, copyMs: blink.forks.copyMs } }),
  };
}
