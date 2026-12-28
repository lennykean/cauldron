// Runs one program in a new container, and collects what it writes. For programs in wasm
// that make Linux's calls directly.
import { Container } from '../../web/container.js';

/**
 * @param {{ files: Record<string, Uint8Array | object>, args: string[], timeout?: number, mounts?: object[],
 *   machine?: object, image?: string }} options
 *   `files` as in container.js, `mounts` as in the machine's `ContainerSpec`, and the others from disk.mjs.
 * @returns {Promise<{ output: string, status: number | string }>} the status in the layout of `wait`, or why
 *   there is none
 */
export async function runProgram({ files, args, timeout = 60_000, mounts = [], machine, image = '' }) {
  const chunks = [];
  const container = await Container.start({
    files,
    args,
    settings: { mounts, image },
    machine,
    onOutput: (bytes) => chunks.push(bytes),
    onLog: (text) => chunks.push(new TextEncoder().encode(`${text}\n`)),
  });
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, timeout, 'timeout')));
  const status = await Promise.race([container.ended, late]).catch((error) => error.message);
  clearTimeout(timer);
  await container.stop();
  return { output: Buffer.concat(chunks).toString(), status };
}
