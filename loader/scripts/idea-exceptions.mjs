// Compares Asyncify with unwinding by exceptions, for two hand-written functions.
// See web/idea-exceptions.js.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInChrome } from './lib/chrome.mjs';
import { root } from './lib/loader.mjs';
import { buildVariants } from './lib/variants.mjs';

await buildVariants(['idea-anywhere'], ['zlib', 'lua', 'sqlite']);
const { times, works, apart } = await runInChrome('/web/idea-exceptions.html');
const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];
for (const [f, variants] of Object.entries(times)) {
  console.log(`\n${f}`);
  const base = Object.values(variants)[0];
  for (const [name, list] of Object.entries(variants)) {
    console.log(`  ${name.padEnd(24)} ${median(list).toFixed(1).padStart(6)} ms  ${median(list.map((ms, i) => ms / base[i])).toFixed(2)}x`);
  }
  const { stopped, savedBytes, correct, left } = works[f];
  console.log(`  stopped in the middle: ${stopped}, saved ${savedBytes} bytes, result after resuming ${correct ? 'correct' : 'WRONG'}, ${left} bytes left over`);
  if (!stopped || !correct || left) process.exitCode = 1;
}
console.log('\nReal programs, taken apart at different check-ins');
for (const [name, sizes] of Object.entries(apart)) {
  console.log(`  ${name.padEnd(8)} ${sizes.length} times, ${Math.min(...sizes)} to ${Math.max(...sizes)} bytes of variables`);
}
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'idea-exceptions.json'), JSON.stringify({ date: new Date().toISOString(), times, works, apart }, null, 1));
