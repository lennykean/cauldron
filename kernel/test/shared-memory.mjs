// Runs the tests of src/shared_memory/space.rs, which keeps track of the pages in a
// container's shared memory. They are an ordinary program and need no kernel.
//   node test/shared-memory.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const program = `${root}/build/shared-memory-test`;
mkdirSync(`${root}/build`, { recursive: true });
execFileSync('rustc', ['--edition', '2024', '--test', '-O', `${root}/babayaga/src/shared_memory/space.rs`, '-o', program],
  { stdio: 'inherit' });
execFileSync(program, ['--quiet'], { stdio: 'inherit' });
