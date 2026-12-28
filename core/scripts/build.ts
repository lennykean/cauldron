/**
 * Builds the test server and the engine for browsers and Node into `dist`: `npm run build`.
 *
 *     npm run build -- [server] [web] [--quick]
 *
 * With --quick, building the engine takes less time, and the result is larger and slower. Without it,
 * this takes the result of another worktree if there is one.
 */

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './tools.ts';

const quick = process.argv.includes('--quick');
const what = process.argv.slice(2).filter((argument) => argument !== '--quick');
const wants = (part: string) => what.length === 0 || what.includes(part);

/** Builds a part in a process of its own, unless the same sources have been built before. */
function reuse(part: string, ...results: string[]): void {
  const sources = ['crates', 'scripts', 'Cargo.toml', 'Cargo.lock'].map((path) => `core/${path}`);
  const command = [process.execPath, 'core/scripts/build.ts', part];
  run('node', '../tools/reuse.ts', `engine-${part}`, '--from', ...sources, '--to', ...results.map((path) => `core/dist/${path}`), '--', ...command);
}
const mayReuse = !quick && process.env.REUSE !== 'no';

const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
if (wants('server') && mayReuse) reuse('server', 'wci-core-server');
else if (wants('server')) {
  // Only tests run this one, and the best code for it would take ten times as long to compile.
  const profile = 'quick';
  run('cargo', 'build', '--profile', profile, '--package', 'wci-core-server');
  copyFileSync(join(root, 'target', profile, 'wci-core-server'), join(dist, 'wci-core-server'));
}
if (wants('web') && mayReuse) reuse('web', 'web', 'stand-ins');
else if (wants('web')) {
  const profile = quick ? 'quick' : 'web';
  run('cargo', 'build', '--profile', profile, '--package', 'wci-core-web', '--package', 'wci-stand-ins-web', '--target', 'wasm32-unknown-unknown');
  for (const [folder, name] of [
    ['web', 'wci_core_web'],
    ['stand-ins', 'wci_stand_ins_web'],
  ]) {
    run('wasm-bindgen', '--target', 'web', '--remove-name-section', '--out-dir', `dist/${folder}`, `target/wasm32-unknown-unknown/${profile}/${name}.wasm`);
  }
}
