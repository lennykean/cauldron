/** Loads the test programs, as files for a container. */
export async function loadPrograms() {
  const at = (path) => new URL(`../build/${path}`, import.meta.url);
  const names = await (await fetch(at('programs.json'))).json();
  const files = await Promise.all(names.map(async (name) => {
    const response = await fetch(at(`programs/${name}.wasm`));
    return [`/bin/${name}`, new Uint8Array(await response.arrayBuffer())];
  }));
  return Object.fromEntries(files);
}
