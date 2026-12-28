// Runs a wasm program in a container of our kernel, in Node:
//   node kernel/test/net/container.ts PROGRAM.wasm [ARGUMENT...]
// Its output goes to our output, and we end with its exit code, or with 128 + the signal that ended
// it. When something breaks, the error output says why. The container has no network besides
// loopback, like those of `docker run --network none`. It is removed at the end, and that has to
// work whatever the program has left behind.
import { readFileSync, writeSync } from 'node:fs';
import { basename } from 'node:path';
import { Container, Machine } from '../../web/container.js';

const [file, ...args] = process.argv.slice(2);
const program = `/t/${basename(file, '.wasm')}`;
const report = (text: string): void => void writeSync(2, `${text}\n`);
try {
  const machine = await Machine.start({
    network: { isOffline: true, world: process.env.WORLD ? new URL(process.env.WORLD, import.meta.url).href : undefined },
    onLog: report,
    onBroken: (stack: string) => report(`The program broke: ${stack}`),
  });
  const container = await Container.start({
    machine,
    files: {
      [program]: new Uint8Array(readFileSync(file)),
      '/etc/hostname': { content: new TextEncoder().encode('test\n') },
    },
    args: [program, ...args],
    // linux-calls.c looks at TRACE.
    env: ['PATH=/usr/bin:/bin', 'HOME=/root', ...(process.env.TRACE ? ['TRACE=1'] : []), ...(process.env.SPEED ? ['SPEED=1'] : [])],
    settings: {
      hostname: 'test',
      networks: process.env.WORLD ? [{
        network: 'app',
        address: '172.18.0.2',
        prefixLength: 16,
        gateway: '172.18.0.1',
        mac: '02:42:ac:12:00:02',
        names: ['test'],
      }] : [],
    },
    onOutput: (bytes: Uint8Array) => writeSync(1, bytes),
  });
  const status = await container.ended;
  await container.stop();
  // The reason may still be on its way.
  if (status) await new Promise((resolve) => setTimeout(resolve, 50));
  process.exit(status & 0x7f ? 128 + (status & 0x7f) : status >> 8);
} catch (error) {
  report((error as Error).message);
  process.exit(70);
}
