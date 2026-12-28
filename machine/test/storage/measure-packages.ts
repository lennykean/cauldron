// How long `npm install`, `git status`, `git checkout` and `rm -rf node_modules` take in a volume,
// without the emulator:
//   node test/storage/measure-packages.ts [files]             in Node
//   node test/storage/measure-packages.ts [files] --chrome    in Chrome, with its private file system
//   … --chrome --in-memory                                    the same as in a private window
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';
import { measurePackages, Packages } from './packages.ts';

limitThisScript({ megabytes: 4000, seconds: 900 });

const files = Number(process.argv.slice(2).find((text) => /^\d+$/.test(text)) ?? 30_000);
const programs = fileURLToPath(new URL('../../../kernel/build/programs', import.meta.url));

async function inChrome(isInMemory: boolean): Promise<void> {
  const dist = await buildFiles({ more: [fileURLToPath(new URL('./packages-page.ts', import.meta.url))] });
  dist.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="packages-page.js"></script>'));
  const server = await startServer({ dist, programs });
  const chrome = await startChrome();
  console.log(`${chrome.version}, files ${isInMemory ? 'in memory' : 'on the disk'}`);
  try {
    const page = await chrome.openPage(`${server.url}/dist/index.html`, {
      keepsFiles: !isInMemory,
      onConsole: (type, text) => console.log(type === 'log' ? text : `[${type}] ${text}`),
    });
    await page.evaluate(`packages.measure(${files})`);
  } finally {
    await chrome.close();
    server.close();
  }
}

async function inNode(): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-packages-'));
  const read = async (path: string) => new Uint8Array(readFileSync(join(programs, '..', path)));
  try {
    await measurePackages(() => Packages.open(read, { folder }), files, console.log);
  } finally {
    rmSync(folder, { recursive: true });
  }
}

await (process.argv.includes('--chrome') ? inChrome(process.argv.includes('--in-memory')) : inNode());
process.exit();
