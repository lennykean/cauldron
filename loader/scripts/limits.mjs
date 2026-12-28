// Counts how many wasm memories fit into one page.
import { runInChrome } from './lib/chrome.mjs';

await runInChrome('/web/limits.html', {
  onMessage: ({ name, counts }) =>
    console.log(`${name.padEnd(38)} ${counts.reduce((a, b) => a + b, 0)}${counts.length > 1 ? `  (${counts.join(' + ')})` : ''}`),
});
