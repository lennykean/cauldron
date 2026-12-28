// Something on the disk is damaged: what somebody reads in the page, and whether one click brings everything back.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/damage.ts --out FOLDER [KIND...]
//
// The kinds are below, in `KINDS`. Without any, it tries all of them, each in a browser of its own. It uses
// Chromium, our machine and our kernel. The project is the small shop next to this file.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder, testsFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { serveRepository } from './repository.ts';

interface Kind {
  /** The row of the container that cannot start any more, and what it says. Without it, everything starts. */
  row?: string;
  says?: RegExp;
  /** The button that helps. */
  button?: string;
  /** Which store is damaged, and how. */
  store: RegExp;
  how: How;
  /** What of it is there for people to read afterwards, on the volume or the container with this name. */
  reads: { volume?: string; container?: string; text: RegExp };
  /** What must be as it was. */
  keeps: ('database' | 'files' | 'large' | 'container')[];
}
type How = 'snapshot' | 'several' | 'middle' | 'half' | { line: string };

const VOLUME = { says: /volume damaged/, button: 'Repair and Start' };
const KINDS: Record<string, Kind> = {
  database: { row: 'db', ...VOLUME, store: /^volume-shop_db\.index$/, how: 'snapshot', reads: { volume: 'shop_db', text: /^All files of shop_db-damaged/ }, keeps: ['database', 'files', 'large', 'container'] },
  code: { row: 'shop-dev', ...VOLUME, store: /^volume-shop\.index$/, how: 'snapshot', reads: { volume: 'shop', text: /^All files of shop-damaged/ }, keeps: ['database', 'files', 'large', 'container'] },
  // Hours of work are behind the damage. Without a word, all of them would be gone.
  middle: { row: 'shop-dev', ...VOLUME, store: /^volume-shop\.index$/, how: 'middle', reads: { volume: 'shop', text: /^What was left of shop-damaged.* Something that was changed .* is missing/ }, keeps: ['database', 'container'] },
  several: { row: 'shop-dev', ...VOLUME, store: /^volume-shop\.index$/, how: 'several', reads: { volume: 'shop', text: /^What was left of shop-damaged.* Something is missing in 4 places/ }, keeps: ['database', 'container'] },
  data: { row: 'shop-dev', ...VOLUME, store: /^volume-shop\.data$/, how: 'half', reads: { volume: 'shop', text: /with zeros where data is gone: .*large\.bin/ }, keeps: ['database', 'files', 'container'] },
  container: { row: 'db', says: /files damaged/, button: 'Repair and Start', store: /^container-DB\.index$/, how: 'snapshot', reads: { container: 'shop-db-1', text: /^(What was left|All files) of shop-db-1/ }, keeps: ['database', 'files', 'large', 'container'] },
  // The registry has the image, so it comes back with the next start.
  image: { row: 'db', store: /^layer-.*\.tar$/, how: 'half', reads: { text: /./ }, keeps: ['database', 'files', 'large', 'container'] },
  list: { store: /^engine-[01]$/, how: { line: '"volume/shop_db"' }, reads: { volume: 'shop_db', text: /found again with all of its files/ }, keeps: ['database', 'files', 'large', 'container'] },
};

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string', default: join(cacheFolder, 'story', 'damage') }, page: { type: 'string' } } });
mkdirSync(options.out, { recursive: true });
if (positionals.length !== 1) {
  const failed = [];
  for (const kind of positionals.length ? positionals : Object.keys(KINDS)) {
    console.log(`\n${kind}`);
    const { status } = spawnSync(process.execPath, [import.meta.filename, kind, '--out', options.out, ...(options.page ? ['--page', options.page] : [])], { stdio: 'inherit' });
    if (status !== 0) failed.push(kind);
  }
  console.log(failed.length ? `\nFAILED: ${failed.join(', ')}` : '\nAll kinds are fine');
  process.exit(failed.length ? 1 : 0);
}
const [name] = positionals as [string];
const kind = KINDS[name];
if (!kind) throw new Error(`There is no kind ${name}, only ${Object.keys(KINDS).join(', ')}`);
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const repository = await serveRepository(join(testsFolder, 'story/shop'), 'shop');
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }), server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 1400 });
const picture = (step: string) => page.screenshot({ path: join(options.out, `${name}-${step}.png`) });
const LINES = 20_000;
/** Some that nobody has changed for a minute. */
const FILES = ['compose.yaml', 'one.txt', 'later-0.txt', 'later-1.txt', 'notes.txt'];
const psql = `psql -U shop -d shop -tA`;
let code = 0;
try {
  const list = await viewOf('containers');
  await list.waitForSelector('input[role=combobox]', { timeout: 30_000 });
  await page.keyboard.type(repository.address);
  await sleep(500);
  await page.keyboard.press('Enter');
  let project = await viewOf('project');
  const row = async (name: string) => {
    // The window becomes that of the project, and then the page is a new one.
    project = await viewOf('project');
    return project.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
  };
  await until('everything to run', async () => /running|healthy/.test(await row('web')), 240_000);
  let engine = await engineOf(page);
  const look = async () => {
    const dev = (command: string) => run(engine, 'shop-dev', `cd /workspaces/shop && ${command}`);
    return {
      database: (await run(engine, 'shop-db-1', `${psql} -c "select count(*), sum(number) from work"`)).trim(),
      // The one that was changed last can be without that change.
      files: (await dev(`ls | grep -v lost+found | wc -l; cat ${FILES.join(' ')} | sha256sum`)).trim(),
      large: (await dev('sha256sum < large.bin')).trim(),
      container: (await run(engine, 'shop-db-1', 'cat /root/notes.txt; ls /root/many | wc -l')).trim(),
    };
  };
  await run(engine, 'shop-db-1', `${psql} -c "create table work as select number, repeat('x', 100) as text from generate_series(1, ${LINES}) number"`);
  await run(engine, 'shop-db-1', `mkdir /root/many && cd /root/many && seq 300 | xargs touch && echo 'in the container' > /root/notes.txt`);
  await run(engine, 'shop-dev', `cd /workspaces/shop && head -c 20000000 /dev/urandom > large.bin && seq 1500 | xargs touch && echo 'the first line' > one.txt`);
  // What is younger than a minute could also be missing because of a power cut.
  say('waiting for more than a minute');
  for (let time = 0; time < 7; time++) {
    await sleep(11_000);
    await run(engine, 'shop-dev', `cd /workspaces/shop && echo ${time} > later-${time}.txt`);
  }
  await run(engine, 'shop-db-1', `${psql} -c "insert into work values (1000000, 'the last line')"`);
  await run(engine, 'shop-dev', `cd /workspaces/shop && seq 1501 3000 | xargs touch && echo 'the last line' > notes.txt`);
  const before = await look();
  say(`before: ${JSON.stringify(before)}`);
  const db = await engine.docker.containers.inspect('shop-db-1');
  // The lowest layer, which nothing else has. The dev container has another image.
  const { RootFS } = await engine.docker.images.inspect(db.Image);
  const store = kind.store.source.replace('DB', db.Id).replace('layer-.*', `layer-${RootFS!.Layers![0]!.slice(7)}`);

  const { origin, pathname } = new URL(page.url());
  await page.goto(`${origin}/nothing-is-here`);
  say(await until('the engine to end', () => page.evaluate(damage, store, kind.how), 30_000) as string);
  await page.goto(`${origin}${pathname}`);
  // They come back later, and open the project.
  const containers = await viewOf('containers');
  const shop = await containers.waitForSelector('::-p-xpath(//*[@data-row]//*[text()="shop"])', { timeout: 60_000 });
  await shop!.click({ count: 2 });
  project = await viewOf('project');
  if (kind.says) {
    await until('the page to say what is wrong', async () => kind.says!.test(await row(kind.row!)), 40_000).catch(async (error) => {
      say(`it says: ${await row(kind.row!)}`);
      throw error;
    });
    say(`it says: ${await row(kind.row!)}`);
    await sleep(500);
    await picture('1-damaged');
    // Somebody clicks where the page stays, and not where the window is about to change.
    for (let seen: Frame | undefined; seen !== project; project = await viewOf('project')) {
      seen = project;
      await sleep(4000);
    }
    const repair = await project.waitForSelector(`::-p-aria([name="${kind.button}"][role="button"])`, { visible: true, timeout: 10_000 });
    // It does nothing while the others are still being made.
    await until('the button to work', () => repair!.evaluate((button) => !(button as HTMLButtonElement).disabled), 30_000);
    const clicked = performance.now();
    await repair!.click();
    await until('its container to run', async () => /running|healthy/.test(await row(kind.row!)), 90_000);
    say(`it runs ${Math.round(performance.now() - clicked)} ms after the click`);
  }
  await until('everything to run', async () => /running|healthy/.test(await row('web')) && /running|healthy/.test(await row('db')), 120_000).catch(async (error) => {
    for (const name of ['shop-dev', 'db', 'web']) say(`${name}: ${await row(name)}`);
    throw error;
  });
  await sleep(500);
  await picture('2-repaired');
  engine = await engineOf(page);
  const after = await look();
  say(`after: ${JSON.stringify(after)}`);
  const { volume, container, text } = kind.reads;
  const labels = volume ? (await engine.docker.volumes.inspect(volume)).Labels : container ? (await engine.docker.containers.inspect(container)).Config.Labels : { 'cauldron.rescued': '-' };
  say(`they read: ${labels?.['cauldron.rescued']}`);
  const names = labels?.['cauldron.rescued.names'];
  if (names) say(`and these names: ${names.trim().split('\n').slice(0, 8).join(', ')}`);
  if (!text.test(labels?.['cauldron.rescued'] ?? '')) throw new Error(`This does not say what happened: ${labels?.['cauldron.rescued']}`);
  // What is not as it was has to be in there.
  const lines = names?.trim().split('\n') ?? [];
  const [had, has] = [before, after].map(({ files }) => Number(files.split('\n')[0]));
  const said = lines.reduce((sum, line) => sum + (line.startsWith('changes ') ? Number(line.split(' ')[3]) : line.startsWith('missing ') ? 1 : 0), 0);
  if (after.large !== before.large && !lines.some((line) => line.endsWith(' large.bin'))) throw new Error('Nobody says that large.bin is not right');
  if (has! < had! && said < had! - has!) throw new Error(`${had! - has!} files are gone, and it only says ${said}`);
  const lost = kind.keeps.filter((what) => after[what] !== before[what]);
  if (lost.length) throw new Error(`Something is missing: ${lost.join(', ')}`);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
process.exit(code);

/** Runs in the page, and damages a store. Fails as long as somebody has it open. */
async function damage(store: string, how: How): Promise<string> {
  const find = async (folder: FileSystemDirectoryHandle): Promise<FileSystemFileHandle[]> => {
    const found: FileSystemFileHandle[] = [];
    for await (const entry of (folder as unknown as { values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle> }).values()) {
      if (entry.kind === 'directory') found.push(...(await find(entry as FileSystemDirectoryHandle)));
      else if (new RegExp(store).test(entry.name)) found.push(entry as FileSystemFileHandle);
    }
    return found;
  };
  const files = await Promise.all((await find(await navigator.storage.getDirectory())).map(async (file) => ({ file, bytes: new Uint8Array(await (await file.getFile()).arrayBuffer()) })));
  const { file, bytes } = files.sort((a, b) => b.bytes.length - a.bytes.length)[0] ?? {};
  if (!file || !bytes) throw new Error(`There is no ${store}`);
  const places: { position: number; data: Uint8Array<ArrayBuffer> }[] = [];
  let size = bytes.length;
  let text = '';
  if (how === 'half') {
    size = Math.floor(bytes.length / 2);
    text = `${file.name} had ${bytes.length} bytes, and ends at ${size} now`;
  } else if (typeof how === 'object') {
    const line = new TextDecoder('latin1').decode(bytes).lastIndexOf(how.line);
    if (line < 0) throw new Error(`There is no ${how.line} in ${file.name}`);
    places.push({ position: line, data: new Uint8Array(5) });
    text = `${file.name} has 5 zeros in the line of ${how.line}`;
  } else {
    const view = new DataView(bytes.buffer);
    const headers = [0, 4096].map((at) => [8, 16, 24].map((field) => Number(view.getBigUint64(at + field, true))));
    const [generation, start, length] = headers.sort(([a], [b]) => b! - a!)[0] as [number, number, number];
    const changes = [];
    for (let at = start + length; at + 8 < bytes.length && view.getUint32(at, true); at += 8 + view.getUint32(at, true)) changes.push(at);
    text = `snapshot ${generation} of ${file.name} has ${length} bytes, and ${changes.length} changes come after it. `;
    if (how === 'snapshot') places.push({ position: start + Math.floor(length / 2), data: new Uint8Array(100) });
    // One of them is in the first tenth, where the files were made, and all hits together are a few bytes.
    const hits = how === 'middle' ? [0.5] : how === 'several' ? [0.1, 0.3, 0.5, 0.7] : [];
    for (const part of hits) places.push({ position: changes[Math.floor(changes.length * part)]! + 9, data: new Uint8Array(20).fill(255) });
    text += `Damaged at ${places.map(({ position }) => position).join(', ')}`;
  }
  const out = await file.createWritable({ keepExistingData: true });
  if (size !== bytes.length) await out.truncate(size);
  for (const place of places) await out.write({ type: 'write', ...place });
  await out.close();
  return text;
}

/** A view of ours, in whichever frame it is. The project opens in a frame of its own. */
async function viewOf(name: string): Promise<Frame> {
  const found = await until(`the view ${name}`, async () => {
    for (const frame of page.frames()) {
      if (await frame.evaluate((name: string) => document.body?.dataset.view === name, name).catch(() => false)) return frame;
    }
    return undefined;
  }, 90_000);
  return found as Frame;
}
