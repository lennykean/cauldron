// `docker run` in the terminal first downloads the image, and for that time there is no container. The list shows a row
// for the download, with how far it is, and the container takes over from there.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/pulls.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { listOn } from './list.ts';
import { inFront } from './story.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'pulls') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
const picture = (name: string) => page.screenshot({ path: join(options.out, `${name}.png`) });
const DOWNLOAD = /^nginx:latest .*(?:downloading, .* MB|unpacking)/;
let code = 0;
try {
  await downloads();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** A small image is there within two seconds, so the page itself notes every text that a row has had. It runs in the page. */
function remember(): void {
  const seen: string[] = [];
  Object.assign(globalThis, { seen });
  const note = () => {
    for (const row of document.querySelectorAll<HTMLElement>('[role="row"]')) {
      const text = row.innerText.replace(/\s+/g, ' ');
      if (!seen.includes(text)) seen.push(text);
    }
  };
  new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true });
}

async function downloads(): Promise<void> {
  const { viewOf } = listOn(page);
  const list = await viewOf('containers');
  const { command, typeInTerminal } = await inFront(page);
  await command('workbench.action.terminal.new');
  const rows = () => list.$$eval('[role="row"]', (rows) => rows.map((row) => (row as HTMLElement).innerText.replace(/\s+/g, ' ')));
  const everSeen = () => list.evaluate(() => (globalThis as unknown as { seen: string[] }).seen);
  await list.evaluate(remember);
  await typeInTerminal('docker run -d --name web nginx\r');
  await until('the download', async () => (await everSeen()).some((row) => DOWNLOAD.test(row)), 60_000);
  await picture('downloads');
  await until('the container', async () => (await rows()).some((row) => /web nginx.*running/.test(row)), 120_000);
  await until('the row of the download to go', async () => !(await rows()).some((row) => row.startsWith('nginx:latest')), 5_000);
  await picture('runs');
  const seen = (await everSeen()).filter((row) => row.startsWith('nginx:latest'));
  if (seen.length === 0 || !seen.every((row) => row.includes('pulled by cauldron-terminal'))) throw new Error(`The rows said: ${seen.join('; ')}`);
  say(`the list had a row while the terminal downloaded: ${[seen[0], seen.at(-1)].join(' ... ')}`);
  say('then the container has the row, and the download is gone');
}
