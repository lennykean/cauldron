// Measures how long the Rust wasm loader itself takes in Chrome (including a ~10 MB module).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInChrome } from './lib/chrome.mjs';
import { root } from './lib/loader.mjs';
import { PROGRAMS } from './lib/variants.mjs';

const programs = [...PROGRAMS];
if (existsSync(join(root, 'build', 'programs', 'large10mb.wasm'))) programs.push('large10mb');

const results = [];
console.log('program      size in KiB  check-ins (ms)  save=fork (ms)  save=anywhere (ms)');
await runInChrome(`/web/loader-time.html?options=${encodeURIComponent(JSON.stringify({ programs }))}`, {
  timeout: 300_000,
  onMessage(result) {
    results.push(result);
    const { program, bytesIn, checkinsMs, forkMs, anywhereMs } = result;
    console.log(
      `${program.padEnd(10)} ${(bytesIn / 1024).toFixed(0).padStart(13)}`
      + ` ${checkinsMs.toFixed(1).padStart(15)}`
      + ` ${(forkMs !== null ? forkMs.toFixed(1) : 'not needed').padStart(15)}`
      + ` ${anywhereMs.toFixed(1).padStart(19)}`,
    );
  },
});
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'loader-time.json'), JSON.stringify({ date: new Date().toISOString(), results }, null, 1));
