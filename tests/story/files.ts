// The files of any place in the explorer: a folder with a big file comes from this PC, goes from one volume to another
// and into a container that does not run, and back to this PC.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/files.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/files.ts
import assert from 'node:assert/strict';
import { createHash, randomFillSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { ElementHandle } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const MB = 1024 * 1024;
const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'files') }, size: { type: 'string', default: '200' } } });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

// What is on this PC. It is the same each time, except for the bytes of the big file.
const onPc = join(options.out, 'colours');
mkdirSync(join(onPc, 'src', 'deep'), { recursive: true });
const big = randomFillSync(Buffer.alloc(Number(options.size) * MB));
const hash = createHash('sha256').update(big).digest('hex');
writeFileSync(join(onPc, 'big.bin'), big);
writeFileSync(join(onPc, 'README.md'), '# Colours\n');
for (let i = 0; i < 150; i++) writeFileSync(join(onPc, 'src', 'deep', `${i}.txt`), `${i}\n`);

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
// What VS Code copies stays here, and does not go to the clipboard of whoever runs this.
await page.evaluate(() => {
  let items: ClipboardItem[] = [];
  Object.assign(navigator.clipboard, {
    write: async (next: ClipboardItem[]) => void (items = next),
    read: async () => items,
    writeText: async (text: string) => void (items = [new ClipboardItem({ 'text/plain': text })]),
    readText: async () => '',
  });
});
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const engine = await engineOf(page);
const both = (command: string) => run(engine, 'both', command);
let code = 0;
try {
  await start(engine, 'both', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['shop:/shop', 'data:/data'], Init: true } });
  await engine.docker.containers.create({ name: 'still', Image: 'alpine:3.20.5' });
  for (const volume of ['shop', 'data']) await editor.command('cauldron.openFiles', { volume, path: '/' });
  await comesFromThePc();
  await goesToAnotherVolume();
  await goesToAContainer();
  await goesBackToThePc();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  console.log(editor.log.slice(-15).join('\n'));
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function comesFromThePc(): Promise<void> {
  const { x, y } = await middleOf(await row('shop'));
  const began = performance.now();
  // As the browser does it when somebody drags a folder in from the desktop.
  const session = await page.createCDPSession();
  const data = { items: [], files: [onPc], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await session.send('Input.dispatchDragEvent', { type, x, y, data });
  await until('all files in the volume', async () => (await both('find /shop/colours -type f | wc -l').catch(() => '')).trim() === '152', 120_000);
  await until('the big file', async () => (await both('sha256sum /shop/colours/big.bin').catch(() => '')).startsWith(hash), 300_000);
  say(`a folder with 152 files and ${options.size} MB has come from this PC in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  await picture('from-the-pc');
}

async function goesToAnotherVolume(): Promise<void> {
  // What VS Code itself knows nothing about.
  await both('chmod 700 /shop/colours/README.md && ln -s README.md /shop/colours/link');
  const look = (folder: string) => both(`cd ${folder} && stat -c '%a %N' * && sha256sum big.bin && find . | wc -l`);
  const before = await look('/shop/colours');
  assert.match(before, /700 .*README/);
  const began = performance.now();
  await select('shop', 'colours');
  await editor.command('filesExplorer.copy');
  await select('data');
  await editor.command('filesExplorer.paste');
  await until('the copy', async () => (await look('/data/colours').catch(() => '')) === before, 120_000);
  say(`its copy in the other volume has everything, also permissions and links, after ${((performance.now() - began) / 1000).toFixed(1)} s`);

  // Now to move it, with a name that is free there.
  await engine.cauldron.files.move({ volume: 'shop' }, '/colours', '/moved');
  await select('shop', 'moved');
  await editor.command('filesExplorer.cut');
  await select('data');
  await editor.command('filesExplorer.paste');
  await until('the folder to move', async () => (await both('ls /data; echo; ls /shop')) === 'colours\nmoved\n\n', 120_000);
  assert.equal(await look('/data/moved'), before);
  say('and it moves there');
  await picture('in-both-volumes');
}

/** It has never run. */
async function goesToAContainer(): Promise<void> {
  const { Id } = await engine.docker.containers.inspect('still');
  await editor.command('cauldron.openFiles', { container: Id, path: '/root' });
  await select('data', 'colours');
  await editor.command('filesExplorer.copy');
  await select('still: /root');
  await editor.command('filesExplorer.paste');
  await until('the copy in the container', async () => {
    const found = await engine.cauldron.files.list({ container: Id }, '/root/colours').catch(() => []);
    return found.length === 4 && found.find(({ name }) => name === 'README.md')?.mode === 0o700;
  }, 120_000);
  say('it is in a container that has never run');
}

async function goesBackToThePc(): Promise<void> {
  // Nobody can click in the browser's own dialog here, so a folder of the page takes the place of one on this PC.
  await page.evaluate(() => {
    const showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
    Object.assign(window, { showDirectoryPicker });
  });
  await select('data', 'colours');
  await editor.command('explorer.download');
  const found = await until('the download', () =>
    page.evaluate(async (size) => {
      const downloads = await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
      try {
        const folder = await downloads.getDirectoryHandle('colours');
        const deep = await (await folder.getDirectoryHandle('src')).getDirectoryHandle('deep');
        const file = await (await folder.getFileHandle('big.bin')).getFile();
        if (file.size !== size || (await Array.fromAsync(deep.keys())).length < 150) return undefined;
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      } catch {
        return undefined;
      }
    }, big.length), 120_000);
  assert.equal(found, hash);
  say('and it is back on this PC, with every byte');
  await picture('back');
}

/** A row of the explorer: the root of a place, or the first one with this name below it. */
async function row(place: string, name?: string): Promise<ElementHandle<Element>> {
  return until(`${name ?? place} in the explorer`, async () => {
    const rows = await page.$$('.explorer-folders-view .monaco-list-row');
    const names = await Promise.all(rows.map((row) => row.evaluate((it) => it.querySelector('.label-name')?.textContent ?? '')));
    const root = names.findIndex((it) => it.toLowerCase() === place);
    const at = name === undefined ? root : names.findIndex((it, i) => i > root && it === name);
    return root >= 0 && at >= 0 ? rows[at] : undefined;
  }, 30_000);
}

/** Commands of the explorer are for what is selected. An ordinary click would also open or close a folder. */
async function select(place: string, name?: string): Promise<void> {
  await (await row(place, name)).click({ button: 'right' });
  await until('the menu', () => page.$('.context-view .monaco-menu'));
  await page.keyboard.press('Escape');
  await sleep(300);
}

async function middleOf(element: ElementHandle<Element>): Promise<{ x: number; y: number }> {
  const { x, y, width, height } = (await element.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}
