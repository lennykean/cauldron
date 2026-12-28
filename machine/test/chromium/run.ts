// Runs the cases in Chrome.
//   node test/chromium/run.ts [text]     only the cases with this text in their name
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';
import { imagesFolder } from '../../cli/images.ts';
import type { Outcome } from './page.ts';

limitThisScript({ megabytes: 6000, seconds: 600 });

const folder = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const rootfs = imagesFolder() ?? '';
const only = (process.argv[2] ?? '').toLowerCase();

const dist = await buildFiles({ more: [folder('./page.ts')] });
dist.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="page.js"></script>'));
const server = await startServer({ dist, programs: folder('../../../kernel/build/programs'), rootfs });
const chrome = await startChrome();
console.log(chrome.version);
let failed = 0;
try {
  const open = () => chrome.openPage(`${server.url}/dist/index.html`, {
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
  });
  const list = await open();
  const cases: { name: string; image?: string; waitsFor?: string }[] = await list.evaluate('machineTests.cases');
  await list.close();
  const hasEmulator = dist.has('emulator.wasm');
  for (const { name, image, waitsFor } of cases) {
    if (!name.toLowerCase().includes(only)) continue;
    if (waitsFor) {
      console.log(`SKIPPED  ${name}: waits for ${waitsFor}`);
      continue;
    }
    if (image && !(hasEmulator && existsSync(join(rootfs, `${image}.tar`)))) {
      console.log(`SKIPPED  ${name}: needs the emulator and ${image}`);
      continue;
    }
    // A new page each time, because Chrome only frees the memories of a page with it.
    const page = await open();
    const { error, measured, ms }: Outcome = await page.evaluate(`machineTests.runCase(${JSON.stringify(name)})`);
    await page.close();
    if (error) failed++;
    console.log(`${error ? 'FAILED' : 'ok'}  ${name} (${(ms / 1000).toFixed(1)} s)`);
    if (error ?? measured) console.log(`    ${(error ?? measured)!.replaceAll('\n', '\n    ')}`);
  }
} finally {
  await chrome.close();
  server.close();
}
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
