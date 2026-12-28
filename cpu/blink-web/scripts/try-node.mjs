// Runs one program in Blink under Node, in a container. For quick checks only:
// the numbers that count come from Chrome.
// usage: node try-node.mjs BUILD IMAGE PROGRAM [ARGS...]     (IMAGE - for none)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { start } from '../web/start.js';
import { moveToContainer } from './container.mjs';

moveToContainer();

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [build, image, ...argv] = process.argv.slice(2);
const { default: createBlink } = await import(pathToFileURL(join(root, 'web', 'dist', `${build}.mjs`)).href);
const programs = ['compute', ...(process.env.PROGRAMS ?? '').split(',').filter(Boolean)];
const { exit, ms, memoryMB } = await start(createBlink, {
  build, argv,
  images: image === '-' ? [] : [readFileSync(join(root, 'web', 'rootfs', `${image}.tar`))],
  files: Object.fromEntries(programs.map((p) => [`/bench/${p}`, readFileSync(join(root, 'bench', 'bin', p))])),
  flags: (process.env.BLINK_FLAGS ?? '').split(' ').filter(Boolean),
  env: { PATH: '/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin', HOME: '/root', ...JSON.parse(process.env.GUEST_ENV ?? '{}') },
});
console.error(`[exit ${exit}] module ${ms.instantiate.toFixed(0)} ms, files ${ms.files.toFixed(0)} ms, run ${ms.run.toFixed(1)} ms, memory ${memoryMB.toFixed(0)} MB`);
process.exit();
