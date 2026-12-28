// Compares random programs before and after the loader has changed them, while
// they are saved and rebuilt at random moments.
//   node scripts/fuzz.mjs [how many] [first seed]
//   node scripts/fuzz.mjs --only=<file in build/random>
// Runs in a container that can use 3 GB of memory at most. Node there has the same
// engine as Chrome.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { cargo, limitedNode } from './lib/docker.mjs';
import { root } from './lib/loader.mjs';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { keep: { type: 'boolean', default: false }, only: { type: 'string' } },
});
if (!values.keep && !values.only) {
  rmSync(join(root, 'build', 'random'), { recursive: true, force: true });
  const [count = 500, first = 1] = positionals;
  cargo(`cargo run --quiet --release --example random_programs -- /work/build/random ${Number(count)} ${Number(first)}`);
}
limitedNode('scripts/lib/compare.mjs', values.only ? [values.only] : []);
