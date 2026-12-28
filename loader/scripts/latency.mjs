// Measures how quickly a running program reacts when the kernel sets its flag.
//   node scripts/latency.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInChrome } from './lib/chrome.mjs';
import { root } from './lib/loader.mjs';
import { PROGRAMS } from './lib/variants.mjs';

const placements = {
  'check-ins everywhere': 'entry=all,loops=all',
  'loops, functions with calls': 'entry=nonleaf,loops=all',
  'loops, recursion': 'entry=cycles,loops=all',
  'only loops': 'entry=none,loops=all',
  'only functions': 'entry=all,loops=none',
};
const options = { programs: PROGRAMS, placements, ms: 900 };
const results = {};
await runInChrome(`/web/latency.html?options=${encodeURIComponent(JSON.stringify(options))}`, {
  timeout: 300_000,
  onMessage({ program, placement, delays }) {
    const sorted = delays.sort((a, b) => a - b);
    const at = (part) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))];
    (results[placement] ??= {})[program] = {
      samples: sorted.length, median: at(0.5), p99: at(0.99), max: sorted.at(-1),
    };
  },
});
const width = Math.max(...Object.keys(placements).map((name) => name.length));
for (const [title, key] of [['Median', 'median'], ['99th percentile', 'p99'], ['Longest', 'max']]) {
  console.log(`\n${title}: time from setting the flag to the check-in, in ms`);
  console.log(`${''.padEnd(width)}  ${PROGRAMS.map((p) => p.padStart(8)).join('')}`);
  for (const [name, row] of Object.entries(results)) {
    console.log(`${name.padEnd(width)}  ${PROGRAMS.map((p) => (row[p][key]?.toFixed(3) ?? '-').padStart(8)).join('')}`);
  }
}
const counts = Object.values(results).flatMap((row) => Object.values(row).map((r) => r.samples));
console.log(`\n${Math.min(...counts)} to ${Math.max(...counts)} samples for each number`);
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'latency.json'), JSON.stringify({ date: new Date().toISOString(), options, results }, null, 1));
