// Somebody fills the space, wants to know what takes it, and frees it: does the page say what is lost, and does the
// browser really give back what it says?
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/space.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/space.ts
//
// Everything that goes here was made by the story, in the engine of a new page.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, start } from './containers.ts';
import { MAIN_KEY, questionAbout, viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'space') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const MB = 1e6;
/** The machine code that the browser makes of programs counts too, and comes and goes as it likes. */
const TOLERANCE = 12 * MB;
/** Written by the machine in case that the disk gets full, see docs/machine.md. In the page it belongs to Cauldron itself. */
const RESERVE = 64 << 20;

const DOCKERFILE = 'FROM alpine:3.20.5\\nRUN head -c 150000000 /dev/urandom > /big\\nRUN head -c 40000000 /dev/urandom > /more\\n';

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
const engine = await engineOf(page);
let pictures = 0;
let commands = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await fills();
  const space = await isFound();
  await resizes(space);
  await frees(space);
  await asksFirst(space);
  await saysTheSameAsDocker();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** An image from a build that nobody uses any more, and the data of a container that is gone. */
async function fills(): Promise<void> {
  await start(engine, 'stays', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['kept:/data'], Init: true } });
  await editor.command('workbench.action.terminal.new');
  await typed(`mkdir -p /tmp/app && cd /tmp/app && printf '${DOCKERFILE}' > Dockerfile && docker build -q -t heavy .`, 240_000);
  await typed("docker run --name old-db -v /var/lib/data alpine:3.20.5 sh -c 'head -c 90000000 /dev/urandom > /var/lib/data/dump.bin'", 120_000);
  await engine.docker.containers.remove('old-db');
  say(`the browser counts ${words(await browserHas())}`);
}

/** Whoever asks Docker comes to the page with a click on the words. */
async function isFound(): Promise<Frame> {
  const text = await typed('docker system df');
  say(`docker system df says:\n${text}`);
  await picture('df');
  for (const line of await page.$$('.terminal-wrapper.active .xterm-rows > div')) {
    if (!(await line.evaluate((it) => it.textContent!.replaceAll('\u00a0', ' ').startsWith('Local Volumes ')))) continue;
    const { x, y, height } = (await line.boundingBox())!;
    await page.mouse.move(x + 60, y + height / 2);
    await sleep(500);
    await page.keyboard.down(MAIN_KEY);
    await page.mouse.move(x + 40, y + height / 2);
    await sleep(500);
    await page.mouse.click(x + 40, y + height / 2);
    await page.keyboard.up(MAIN_KEY);
    break;
  }
  const space = await viewOf(page, 'space', 'Unused, can’t be restored');
  assert.equal(await space.$eval('input[type=search]', (it) => (it as HTMLInputElement).value), 'volume');
  await until('what is in the volume', () => lineOf(space, 'dump.bin'));
  await picture('from-the-terminal');
  await space.focus('input[type=search]');
  await page.keyboard.press('Escape');
  await until('the build', () => lineOf(space, 'heavy'));
  await picture('space');
  assert.ok(await lineOf(space, 'old-db'), 'nobody says whose data it is');
  const { things, layers, used } = await engine.cauldron.kept();
  const sum = [...things, ...layers].reduce((sum, { size }) => sum + (size ?? 0), 0);
  say(`the list adds up to ${words(sum)}, with ${words(RESERVE)} in reserve, of ${words(used!)} in use, and the browser counts ${words(await browserHas())}`);
  assert.ok(Math.abs(used! - sum) < MB, 'something is missing in the list');
  const { total } = await numbersOf(space);
  assert.ok(Math.abs(used! - total) < TOLERANCE, `the page says ${words(total)}`);
  return space;
}

/** The bar is the whole disk, and its size can change right there. */
async function resizes(space: Frame): Promise<void> {
  const press = (name: string) => space.waitForSelector(`::-p-aria([name="${name}"][role="button"])`, { timeout: 10_000 }).then((it) => it!.click());
  const field = () => space.waitForSelector('::-p-aria(Disk size in GB)', { timeout: 10_000 });
  assert.equal((await engine.cauldron.machine()).space!.configured, false);
  assert.doesNotMatch(await space.$eval('header', (it) => it.innerText), / of /);
  assert.equal(await space.$('[data-share="free"]'), null);
  await press('Set limit…');
  await field();
  await page.keyboard.type('0.2');
  await until('the reason', () => lineOf(space, 'At least 1 GB'));
  await picture('too-small');
  await (await field())!.click({ count: 3 });
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  await until('the new size at the top', () => lineOf(space, 'of 5 GB'));
  assert.equal((await engine.cauldron.machine()).space!.size, 5e9);
  await picture('smaller');
  await engine.cauldron.resizeDisk(60e9);
  await until('an explicit limit', () => lineOf(space, 'of 60 GB'), 30_000);
  assert.equal((await engine.cauldron.resetDiskSize()).configured, false);
  await until('automatic storage', () => lineOf(space, 'Set limit…'), 30_000);
  assert.doesNotMatch(await space.$eval('header', (it) => it.innerText), / of /);
  assert.equal(await space.$('[data-share="free"]'), null);
  say('the page follows a change of size and a reset');
}

/** What comes back goes without a question. */
async function frees(space: Frame): Promise<void> {
  await space.click('[aria-label="Reclaimable"]');
  const button = (await space.waitForSelector('::-p-xpath(//button[starts-with(., "Remove ")])', { timeout: 10_000 }))!;
  const promised = sizeIn(await button.evaluate((it) => it.textContent!));
  assert.ok(promised > 180 * MB, 'the build is not in it');
  const [before, shown] = [await browserHas(), await numbersOf(space)];
  await button.click();
  say(`"Remove ${words(promised)}" says: ${await status(space)}`);
  await addsUp(space, shown, promised);
  await gaveBack(before, promised);
  await picture('freed');
  const images = (await engine.docker.images.list()).flatMap(({ RepoTags }) => RepoTags ?? []);
  assert.ok(!images.includes('heavy:latest') && images.includes('alpine:3.20.5'), images.join());
  assert.ok(await lineOf(space, 'old-db'), 'data went without a question');
}

/** What is gone for ever does not go with one click, and Enter keeps it. */
async function asksFirst(space: Frame): Promise<void> {
  const volume = (await engine.cauldron.kept()).things.find(({ kind, neededBy }) => kind === 'volume' && neededBy.length === 0)!;
  const isThere = async () => (await engine.docker.volumes.list()).some(({ Name }) => Name === volume.id);
  for (const row of await space.$$('[role=row]')) {
    if (await row.evaluate((it) => /old-db/.test((it as HTMLElement).innerText))) await (await row.$('input, [role=checkbox]'))!.click();
  }
  const remove = () => space.waitForSelector('::-p-xpath(//button[starts-with(., "Remove ")])', { timeout: 10_000 });
  await (await remove())!.click();
  const { text } = await questionAbout(page, '');
  say(`the question: ${text.replace(/\s*\n\s*/g, ' | ')}`);
  assert.match(text, /dump\.bin/);
  await sleep(300);
  await picture('question');
  await page.keyboard.press('Enter');
  await sleep(1000);
  assert.ok(await isThere(), 'Enter has removed it');
  const [before, shown] = [await browserHas(), await numbersOf(space)];
  await (await remove())!.click();
  await (await questionAbout(page, '')).answer('Remove');
  say(`after "Remove": ${await status(space)}`);
  await addsUp(space, shown, volume.size!);
  await gaveBack(before, volume.size!);
  assert.ok(!(await isThere()));
}

/** Whoever knows Docker sees the same numbers there, before and after. */
async function saysTheSameAsDocker(): Promise<void> {
  await typed('docker build -q -t heavy .', 240_000);
  const { things, layers } = await engine.cauldron.kept();
  const images = things.filter(({ kind }) => kind === 'image');
  const own = new Set(images.flatMap(({ layers }) => layers));
  const sum = [...images, ...layers.filter(({ digest }) => own.has(digest))].reduce((sum, { size }) => sum + (size ?? 0), 0);
  const said = sizeIn(/^Images +\d+ +\d+ +(\S+)/m.exec(await typed('docker system df'))![1]!);
  say(`images take ${words(sum)}, and docker system df says ${words(said)}`);
  assert.ok(Math.abs(said - sum) < 0.01 * sum + MB);
  const before = await browserHas();
  const reclaimed = sizeIn(/^Total reclaimed space: (\S+)/m.exec(await typed('docker system prune -af', 60_000))![1]!);
  say(`docker system prune -af says ${words(reclaimed)}`);
  await gaveBack(before, reclaimed);
  await picture('pruned');
}

interface Numbers {
  total: number;
  inUse: number;
}

/** What the page says at the top. */
async function numbersOf(space: Frame): Promise<Numbers> {
  const text = await space.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
  const total = sizeIn(await space.$eval('header strong', (it) => it.textContent!));
  return { total, inUse: sizeIn(/In use .*?([\d.]+ \wB)/.exec(text)![1]!) };
}

/** What was there before, less what is free now, is what is there now, and nothing has moved to what is in use. */
async function addsUp(space: Frame, before: Numbers, freed: number): Promise<void> {
  const after = await numbersOf(space);
  const says = ({ total, inUse }: Numbers) => `${words(total)}, of which ${words(inUse)} are in use`;
  say(`the page said ${says(before)}, and says ${says(after)} now`);
  // The page rounds each number, and programs that run write a little.
  const isSame = (one: number, other: number) => Math.abs(one - other) < 5 * MB;
  assert.ok(isSame(after.total, before.total - freed), 'the numbers do not add up');
  assert.ok(isSame(after.inUse, before.inUse), 'something has moved to what is in use');
}

async function gaveBack(before: number, promised: number): Promise<void> {
  const since = performance.now();
  let given = 0;
  await until('the browser to give it back', async () => (given = before - (await browserHas())) > promised - TOLERANCE, 40_000).catch(() => {});
  say(`the browser counts ${words(given)} less, ${((performance.now() - since) / 1000).toFixed(1)} s later, and ${words(promised)} were said`);
  assert.ok(Math.abs(given - promised) < TOLERANCE, `${words(promised)} were promised, and the browser gave ${words(given)}`);
}

/** The engine makes a file as large as the disk for some milliseconds, to see how much room there is. That one does not count. */
function browserHas(): Promise<number> {
  return page.evaluate(async () => {
    const counts: number[] = [];
    for (let i = 0; i < 5; i++) {
      counts.push((await navigator.storage.estimate()).usage ?? 0);
      await new Promise((done) => setTimeout(done, 50));
    }
    return Math.min(...counts);
  });
}

function status(space: Frame): Promise<string> {
  return until('the end', () => space.$$eval('header [role=status]', (all) => all.map((it) => (it as HTMLElement).innerText).find((text) => /freed|still there/.test(text))), 60_000);
}

/** A line of the page with these words. */
function lineOf(space: Frame, text: string): Promise<string | undefined> {
  return space.evaluate((text) => document.body.innerText.split('\n').find((line) => line.includes(text)), text);
}

/** What a command says that somebody types in Cauldron's own terminal. */
async function typed(command: string, ms = 30_000): Promise<string> {
  // The end of the one before is on the screen until `clear` runs.
  const end = `${++commands} ended with`;
  await editor.typeInTerminal(`clear; ${command}; echo "${end} $?"\r`);
  const text = await until(`the end of "${command}"`, async () => {
    const text = await editor.terminal();
    return new RegExp(`^${end} \\d+$`, 'm').test(text) ? text : undefined;
  }, ms);
  assert.match(text, new RegExp(`^${end} 0$`, 'm'), text);
  return text;
}

/** `192 MB` or `1.92GB` as bytes. */
function sizeIn(text: string): number {
  const [, number, unit] = /([\d.]+) ?([kKMG]?)B/.exec(text) ?? [];
  return Number(number) * { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 }[unit!]!;
}

function words(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}
