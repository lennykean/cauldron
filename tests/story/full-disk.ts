// What people see when the disk of their computer is full because of something else. The browser says nothing about it.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/full-disk.ts [--out FOLDER]        on a Mac only. CAULDRON_CHROME chooses another browser
//   node tests/story/full-disk.ts --page FOLDER       another build of the page
//   node tests/story/full-disk.ts --long                it stays full until the browser forgets the files for a while
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { PowerDisk } from '../losses/power.ts';
import { addBookmark } from '../src/bookmark.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({ options: { page: { type: 'string' }, long: { type: 'boolean', default: false }, 'no-promise': { type: 'boolean', default: false }, out: { type: 'string', default: join(cacheFolder, 'story', 'full-disk') } } });
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const RESERVE = 64 << 20;
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const own = mkdtempSync(join(tmpdir(), 'full-disk-'));
const disk = new PowerDisk(own, 3 * 2 ** 30);
// Without it, the browser can delete everything at this point. With --no-promise, one can watch that.
if (!options['no-promise']) addBookmark(join(disk.folder, 'profile'));
const editor = await openPage({ address: '', folder: options.page, profile: join(disk.folder, 'profile'), server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
page.on('console', (message) => {
  if (/panic|has stopped/i.test(message.text())) say(`   the console says: ${message.text().slice(0, 300)}`);
});
let code = 0;
try {
  const problems: string[] = [];
  const engine = await until('the engine', () => engineOf(page).catch(() => undefined), 60_000);
  await start(engine, 'worker', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['work:/work'] } });
  const shell = (command: string) => run(engine, 'worker', `cd /work && ${command}`);
  const shown = () => page.$$eval('.statusbar-item, .notification-list-item', (all: Element[]) => all.map((item: Element) => (item as HTMLElement).innerText.replace(/\s+/g, ' ').trim()).filter((text: string) => /\bfull\b/.test(text)));
  const sizeOf = (name: string) => page.evaluate(async (name) => {
    const find = async (folder: FileSystemDirectoryHandle): Promise<number> => {
      for await (const entry of (folder as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (entry.kind === 'file' && entry.name === name) return (await (entry as FileSystemFileHandle).getFile()).size;
        const inside = entry.kind === 'directory' ? await find(entry as FileSystemDirectoryHandle) : 0;
        if (inside) return inside;
      }
      return 0;
    };
    // If the browser has forgotten the files, it says that the state has changed.
    return navigator.storage.getDirectory().then(find).catch(() => 0);
  }, name);
  /** The size of the file that keeps room for what programs have written. */
  const reserve = () => sizeOf('reserve');
  /** All files that the browser keeps for the page, with their sizes in MB. */
  const kept = () => page.evaluate(async () => {
    const files: string[] = [];
    const look = async (folder: FileSystemDirectoryHandle, path: string): Promise<void> => {
      for await (const entry of (folder as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (entry.kind === 'directory') await look(entry as FileSystemDirectoryHandle, `${path}${entry.name}/`);
        else files.push(path + entry.name);
      }
    };
    await look(await navigator.storage.getDirectory(), '').catch(() => {});
    return files.filter((name) => !/room$|reserve$/.test(name)).sort();
  });
  let seen: string[] = [];
  let isOver = false;
  const watching = (async () => {
    for (; !isOver; await sleep(1000)) {
      const now = await kept().catch(() => seen);
      const gone = seen.filter((name) => !now.includes(name));
      if (gone.length) say(`   gone: ${gone.length} of ${seen.length} files, ${gone.slice(0, 4).join(', ')}`);
      if (seen.length > 5 && now.length === 0 && !options.long) problems.push('the browser has deleted everything');
      seen = now;
    }
  })();
  const { space } = await engine.cauldron.machine();
  say(`with an empty disk: ${JSON.stringify(space)}`);
  if (space?.isDiskFull) problems.push('it says that the disk is full too early');
  if (!options['no-promise'] && !space?.isKept) problems.push('the browser does not promise to keep the data');
  await shell('echo before > before; sync');
  // The first look makes the reserve.
  await until('the reserve', async () => (await reserve()) === RESERVE, 60_000);
  await disk.settle(100e6);
  say(`something else has taken all but ${Math.round(disk.room() / 1e6)} MB`);
  // A Mac can refuse things for a second or two while there is still room. Programs hear that, and can go on after it.
  let texts: string[] = [];
  for (let round = 1; round <= 4 && texts.length < 2; round++) {
    let least = Infinity;
    const looking = setInterval(() => (least = Math.min(least, disk.room())), 20);
    const said = await shell(`for i in $(seq 60); do f=large-${round}-$i; head -c 10000000 /dev/urandom > $f && sync $f && sha256sum $f >> sums || { rm -f $f; echo refused at $i; break; }; done 2>&1; echo small > small && cat small || true`);
    clearInterval(looking);
    say(`the program says: ${said.replace(/\s+/g, ' ')}. The least that was free: ${Math.round(least / 1e6)} MB`);
    // busybox says "standard output: I/O error" for every error, but `sync` says which one it was.
    if (/sync: .*I\/O error/.test(said)) problems.push('a flush failed for good');
    if (!/No space left/.test(said)) problems.push('the program does not hear of it');
    texts = await until('the page to say it', async () => ((await shown()).length > 1 ? await shown() : undefined), 20_000).catch(() => []);
    if (texts.length < 2 && least < 45e6) break;
  }
  say(`the page says: ${JSON.stringify(texts)}`);
  if (texts.length < 2) problems.push('the page does not say it');
  await page.screenshot({ path: join(options.out, '1-full.png') });
  if (options.long) {
    // The browser writes its own list of sites every 30 seconds. If that fails, the page sees no files any more.
    await sleep(75_000);
    say(`after 75 more seconds, the page sees ${(await kept().catch(() => [])).length} files`);
    const small = (await shell('head -c 3000000 /dev/zero > into && sync into && echo yes; rm -f into')).trim();
    const large = (await shell('head -c 30000000 /dev/zero > into && sync into && echo yes; rm -f into')).trim();
    say(`still full: 3 MB ${JSON.stringify(small)}, 30 MB ${JSON.stringify(large)}, ${JSON.stringify((await engine.cauldron.machine()).space)}`);
  }
  const during = await reserve();
  const store = await sizeOf('volume-work.data');
  if (during >= RESERVE) problems.push('the reserve was not used');
  disk.empty();
  // The first moment at which a program can write is what counts, whatever the page says. What still fits into the store may
  // come earlier than the reserve, but the store must not grow before.
  const grows = () => shell('if head -c 30000000 /dev/zero > grows 2>/dev/null && sync grows 2>/dev/null; then echo yes; fi; rm -f grows');
  const isBack = await until('room for programs', async () => ((await grows()).includes('yes') ? { store: await sizeOf('volume-work.data'), size: await reserve() } : undefined), 60_000);
  say(`programs can write again. The reserve had ${during >> 20} MB, and has ${isBack.size >> 20} MB. The store had ${store >> 20} MB, and has ${isBack.store >> 20} MB`);
  if (isBack.size !== RESERVE && isBack.store > store) problems.push('a store has grown before the reserve is back');
  await until('the warning to go', async () => !(await engine.cauldron.machine()).space?.isDiskFull, 60_000);
  say(`everything that was written is right: ${(await shell('sha256sum -c sums | grep -vc OK; cat before; head -c 50000000 /dev/zero > more && sync && ls | wc -l')).replace(/\s+/g, ' ')}`);
  if ((await shell('sha256sum -c sums | grep -v OK || true')).trim()) problems.push('files are not right');
  isOver = true;
  await watching;
  await page.reload();
  const again = await until('the engine again', () => engineOf(page).catch(() => undefined), 60_000);
  await until('the container', async () => (await again.docker.containers.start('worker').catch(() => {}), (await again.docker.containers.inspect('worker')).State.Running), 60_000);
  const after = await run(again, 'worker', 'cd /work && sha256sum -c sums | grep -v OK; cat before');
  say(`after a new start: ${after.trim()}`);
  if (after.trim() !== 'before') problems.push('files are not right after a new start');
  if (problems.length) throw new Error(problems.join('; '));
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
disk.close();
rmSync(own, { recursive: true, force: true });
process.exit(code);
