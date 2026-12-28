// Runs the tests in a separate headless Chrome (no Binaryen; uses build/loader.wasm).
//   node scripts/test.mjs [part of a test's name]
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runInChrome } from './lib/chrome.mjs';
import { root } from './lib/loader.mjs';

if (!existsSync(join(root, 'build', 'loader.wasm'))) {
  console.error('Run `npm run build` first.');
  process.exit(1);
}
const only = process.argv[2] ? `?only=${encodeURIComponent(process.argv[2])}` : '';
const results = [];
let place;
await runInChrome(`/web/test.html${only}`, {
  timeout: 300_000,
  onMessage(result) {
    results.push(result);
    if (result.place !== place) console.log(`\nFlag in ${place = result.place}`);
    console.log(`  ${result.ok ? 'ok  ' : 'FAIL'}  ${result.test}`);
    if (result.detail) console.log(`        ${result.detail.replaceAll('\n', '\n        ')}`);
  },
});
const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed} of ${results.length} passed`);
process.exitCode = failed || !results.length ? 1 : 0;
