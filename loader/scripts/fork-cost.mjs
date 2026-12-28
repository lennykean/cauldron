// Measures how long fork takes, with and without workers that wait in reserve.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInChrome } from './lib/chrome.mjs';
import { root } from './lib/loader.mjs';

const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];
const results = [];
console.log('Median of 10 forks, in ms');
console.log('spare workers  memory in use    parent continues  child continues  (saving the stack)  (copying memory)');
await runInChrome('/web/fork-cost.html', {
  onMessage(result) {
    results.push(result);
    const cell = (list, width) => median(list).toFixed(2).padStart(width);
    console.log(`${(result.spares ? 'yes' : 'no').padStart(13)}  ${`${result.megabytes} MiB`.padStart(13)}`
      + `  ${cell(result.parent, 18)}  ${cell(result.child, 15)}  ${cell(result.unwind, 18)}  ${cell(result.copy, 16)}`);
  },
});
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'fork-cost.json'), JSON.stringify({ date: new Date().toISOString(), results }, null, 1));
