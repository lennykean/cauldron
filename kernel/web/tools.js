/** Loads BusyBox, the links for all its tools, and the shell, as files for a container. */
export async function loadTools() {
  const load = (path) => fetch(new URL(`../build/${path}`, import.meta.url));
  const program = async (path) => ({ content: new Uint8Array(await (await load(path)).arrayBuffer()), mode: 0o755 });
  const files = { '/bin/busybox': await program('busybox.wasm'), '/bin/ash': await program('sh.wasm'), '/bin/sh': { link: 'ash' } };
  for (const path of (await (await load('busybox.wasm.links')).text()).trim().split('\n')) {
    files[path] = { link: '/bin/busybox' };
  }
  return files;
}
