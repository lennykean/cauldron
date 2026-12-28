/** Checks TypeScript types, client test copies, Rust formatting and Rust lints: `npm run check`. With `--rust` only the last two. */

import { join } from 'node:path';
import { root, run } from './tools.ts';

if (!process.argv.includes('--rust')) {
  run('node', join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit');
  run('node', 'scripts/copy-client-tests.ts', '--check');
}
run('cargo', 'fmt', '--all', '--', '--check');
const web = ['wci-js', 'wci-core-web', 'wci-stand-ins-web'];
run('cargo', 'clippy', '--workspace', ...web.flatMap((name) => ['--exclude', name]), '--all-targets', '--', '-D', 'warnings');
run('cargo', 'clippy', ...web.flatMap((name) => ['--package', name]), '--target', 'wasm32-unknown-unknown', '--', '-D', 'warnings');
