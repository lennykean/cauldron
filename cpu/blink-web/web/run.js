// Runs programs in Blink from a web page.

const ENV = { PATH: '/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin', HOME: '/root' };
const modules = new Map(), images = new Map(), files = new Map();

async function bytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.arrayBuffer();
}

// Compiles a build once. The time is reported because the first program pays it.
//
// The browser optimizes a module while it runs, based on what the program does.
// Copies share that work. `copy` gives a measurement its own module, so that it
// does not depend on what ran before. The name goes into an unused section.
export async function load(build, copy = '') {
  const key = `${build}/${copy}`;
  if (!modules.has(key)) {
    const t = performance.now();
    let module;
    if (copy) {
      const name = new TextEncoder().encode(copy);
      const code = new Uint8Array(await bytes(`./dist/${build}.wasm`));
      module = await WebAssembly.compile(new Uint8Array([...code, 0, name.length + 1, name.length, ...name]));
    } else {
      module = await WebAssembly.compileStreaming(fetch(`./dist/${build}.wasm`));
    }
    modules.set(key, { module, compileMs: performance.now() - t });
  }
  return modules.get(key);
}

// Image files live in shared memory, so that workers do not copy them. Only the
// image that was used last is kept, because they are large.
async function image(name) {
  if (!images.has(name)) {
    images.clear();
    const r = await fetch(`./rootfs/${name}.tar`);
    if (!r.ok) throw new Error(`${name}: ${r.status}`);
    const shared = new SharedArrayBuffer(+r.headers.get('Content-Length'));
    let at = 0;
    for await (const chunk of r.body) {
      new Uint8Array(shared).set(chunk, at);
      at += chunk.length;
    }
    images.set(name, shared);
  }
  return images.get(name);
}

async function program(name) {
  if (!files.has(name)) files.set(name, await bytes(`./bench/${name}`));
  return files.get(name);
}

export async function run(argv, { build = 'single', copy, image: name, programs = [], env = {}, flags } = {}) {
  const { module } = await load(build, copy);
  const job = {
    build, module, argv, flags,
    env: { ...ENV, ...env },
    images: name ? [await image(name)] : [],
    files: Object.fromEntries(await Promise.all(programs.map(async (p) => ['/bench/' + p, await program(p)]))),
  };
  const worker = new Worker('./worker.js', { type: 'module' });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = (e) => resolve(e.data);
      worker.onerror = (e) => reject(new Error(e.message || 'worker failed to start'));
      job.sent = performance.timeOrigin + performance.now();
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
    // Give the browser time to free its memory before the next program starts.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
