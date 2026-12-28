// Runs command lines in our containers, in the page.
import { Container, Machine } from '../../web/container.js';
import { loadTools } from '../../web/tools.js';

const tools = await loadTools();
const decode = (base64) => Uint8Array.fromBase64(base64);
/** What the kernel said during the last command. */
let log = [];
/** A machine for each command would need more memories than the browser can free in time. */
const machine = await Machine.start({ onLog: (text) => log.push(text), network: { isOffline: true } });

/** Everything that a command starts with. `files` has contents in base64. */
let base;
export function prepare(files) {
  base = { ...tools };
  for (const [path, file] of Object.entries(files)) {
    base[path] = { ...file, content: file.content === undefined ? undefined : decode(file.content) };
  }
}

/** Runs one command, and returns what it wrote and its exit code. */
export async function run(command, { env, hostname, timeout = 20_000 }) {
  log = [];
  const container = await Container.start({
    files: base,
    args: ['/bin/sh', '-c', 'cd /t; exec sh -c "$1" < /dev/null > /tmp/output 2>&1', 'sh', command],
    env,
    settings: { hostname },
    machine,
  });
  try {
    const late = new Promise((resolve) => setTimeout(() => resolve('late'), timeout));
    const status = await Promise.race([container.ended, late]);
    const output = await container.read('/tmp/output');
    return {
      status: status === 'late' ? 'still running' : status & 0x7f ? 128 + (status & 0x7f) : status >> 8,
      output: output.toBase64(),
      log,
    };
  } finally {
    await container.stop();
  }
}
