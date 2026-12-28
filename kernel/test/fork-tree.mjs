// Runs the tests of src/process/fork_tree.rs, which computes copy-on-write memory across
// fork families. They are an ordinary program and need no kernel.
//   node test/fork-tree.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const program = `${root}/build/fork-tree-test`;
mkdirSync(`${root}/build`, { recursive: true });
execFileSync('rustc', ['--edition', '2024', '--test', '-O', `${root}/babayaga/src/process/fork_tree.rs`, '-o', program],
  { stdio: 'inherit' });
execFileSync(program, ['--quiet'], { stdio: 'inherit' });
