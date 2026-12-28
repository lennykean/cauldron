// What is left of the files when somebody closes the tab in the middle of `npm install`, or when
// Chrome is killed:
//   node test/chromium/closing.ts [times]
// Whatever is there has to be exactly what the program did first, and only the last moments may be
// missing. See kernel/programs/packages.c.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { type Chrome, type Page, startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';

limitThisScript({ megabytes: 4000, seconds: 600 });

/** More than can be done before the end. */
const FILES = 300_000;
/** Dirty data goes to the disk after 50 ms, and the disk needs a moment for it. */
const MAX_LOSS = 500;

const times = Number(process.argv[2] ?? 3);
const folder = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const dist = await buildFiles({ more: [folder('../storage/packages-page.ts')] });
dist.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="packages-page.js"></script>'));
const server = await startServer({ dist, programs: folder('../../../kernel/build/programs') });
let failed = 0;

/** When the program had told how many files. */
type Progress = { files: number; at: number }[];

async function open(chrome: Chrome, progress: Progress = []): Promise<Page> {
  const page = await chrome.openPage(`${server.url}/dist/index.html`, {
    keepsFiles: true,
    onConsole: (type, text) => {
      const files = text.match(/(\d+) files$/)?.[1];
      if (type === 'log' && files) progress.push({ files: Number(files), at: performance.now() });
      else console.log(`  [${type}] ${text}`);
    },
  });
  await page.evaluate('packages.open()');
  return page;
}

async function play(name: string, wait: number, end: (chrome: Chrome, page: Page) => Promise<unknown>): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'cauldron-profile-'));
  let chrome = await startChrome(undefined, { profile });
  try {
    const progress: Progress = [];
    const page = await open(chrome, progress);
    // The page is gone before this has an answer.
    page.evaluate(`packages.run(${FILES}, 'tell', 'install')`).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, wait));
    const closed = performance.now();
    await end(chrome, page);
    const told = progress.at(-1)?.files ?? 0;

    await chrome.close();
    chrome = await startChrome(undefined, { profile });
    const again = await open(chrome);
    const start = performance.now();
    const text: string = await again.evaluate(`packages.run(${FILES}, 'verify', 'status', 'remove')`);
    const files = Number(text.match(/^verify: (\d+)/)![1]);
    // The first message for which not all files are there.
    const lost = progress.find((message) => message.files > files);
    const loss = lost ? closed - lost.at : 0;
    if (loss > MAX_LOSS || told === 0) failed++;
    console.log(`${loss > MAX_LOSS || told === 0 ? 'FAILED' : 'ok'}  ${name} after ${wait} ms and ${told} files: ${files} are there, `
      + `${loss.toFixed(0)} ms are lost (checked in ${(performance.now() - start).toFixed(0)} ms)`);
  } catch (error) {
    failed++;
    console.log(`FAILED  ${name} after ${wait} ms: ${(error as Error).message}`);
  } finally {
    await chrome.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

for (let time = 0; time < times; time++) {
  const wait = () => Math.round(500 + 3500 * Math.random());
  await play('the tab is closed', wait(), (_, page) => page.close());
  await play('Chrome is killed', wait(), (chrome) => chrome.kill());
}
server.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
