// Translated code on disk.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { FROM_IMAGE } from '../src/kernel.ts';
import { type Pack, Packs } from '../src/packs.ts';
import type { FileCode } from '../src/translations.ts';
import { translatedModule } from './modules.ts';

const START = 0x40_0000;
const LAYER = '0123456789abcdef'.repeat(4);
const OTHER_LAYER = 'f'.repeat(64);

/** The identity of a file in a layer, as the kernel has it. See `identify` in host.rs. */
function identityOf(layer: string, position: number): string {
  const [first, second, third] = new BigUint64Array(new Uint8Array(Buffer.from(layer, 'hex')).buffer);
  return [first | FROM_IMAGE, second, third, position].join();
}

const code = (more: Partial<FileCode> = {}): FileCode => ({
  machine: 183, identity: identityOf(LAYER, 70_000), path: '/lib/libc.so', start: START, length: 65_536, offset: 4096, memoryMode: 0, ...more,
});
const moduleFor = (address: number) => translatedModule([[address, 7], [address + 64, 8]]);
const seen = Uint32Array.of(START, START + 4, START + 64);

const builds = [1, 2].map((byte) => new Uint8Array(1000).fill(byte));

function temporaryFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  t.after(() => rmSync(folder, { recursive: true }));
  return folder;
}

async function load(packs: Packs, layers: string[], known: string[] = []): Promise<Pack[]> {
  const found: Pack[] = [];
  await packs.load(layers, new Set(known), (pack) => found.push(pack));
  return found.sort((a, b) => a.translation.regions[0] - b.translation.regions[0]);
}

test('the next visit finds what this one has kept', async (t) => {
  const place = temporaryFolder(t);
  const packs = await Packs.open(builds[0], place);
  const files = [code(), code(), code({ memoryMode: 1, start: 0xbfff_0000 }), code({ identity: identityOf(OTHER_LAYER, 512) })];
  const kept = await Promise.all(files.map((file, index) => packs.keep(file, moduleFor(START + 4096 * index), seen)));
  const names = kept.map(({ pack }) => pack);
  assert.equal(new Set(names).size, 4);
  assert.ok(kept.every(({ module }) => WebAssembly.Module.customSections(module, 'regions').length === 1));
  const [build] = readdirSync(place);

  const next = await Packs.open(builds[0], place);
  const found = await load(next, [LAYER]);
  assert.deepEqual(found.map(({ translation }) => translation.pack), names.slice(0, 3));
  for (const [index, { file, translation, seen: hadSeen }] of found.entries()) {
    const { path, ...rest } = files[index];
    assert.deepEqual(file, rest);
    assert.deepEqual([...translation.regions], [START + 4096 * index, START + 4096 * index + 64]);
    assert.deepEqual([...hadSeen], [...seen]);
    assert.equal(translation.bytes, readFileSync(join(place, build, names[index])).length);
    assert.ok(translation.module instanceof WebAssembly.Module);
  }
  assert.equal((await load(next, [LAYER, OTHER_LAYER])).length, 4);
  assert.deepEqual((await load(next, [LAYER], names.slice(1))).map(({ translation }) => translation.pack), names.slice(0, 1));
  // A new one gets another number.
  assert.ok(!names.includes((await next.keep(code(), moduleFor(START), seen)).pack));
});

/** The next visit is a moment later. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const KB = 1024;
/** Makes a pack that is a bit larger than this. */
const seenOf = (kilobytes: number) => new Uint32Array(kilobytes * KB / 4);

test('a pack that is too large for what is left does not take the room of a smaller one', async (t) => {
  const packs = await Packs.open(builds[0], temporaryFolder(t), undefined, { image: 48 * KB, disk: 256 * KB });
  for (const size of [5, 40, 20]) {
    await packs.keep(code(), moduleFor(START), seenOf(size));
    await pause();
  }
  assert.deepEqual((await load(packs, [LAYER])).map(({ seen }) => seen.byteLength / KB).sort((a, b) => a - b), [5, 20]);
});

test('when the disk has enough, what nobody has used for the longest time goes', async (t) => {
  const place = temporaryFolder(t);
  const visit = () => Packs.open(builds[0], place, undefined, { image: 48 * KB, disk: 256 * KB });
  const layers = [...'012345'].map((digit) => digit.repeat(64));
  const keep = async (packs: Packs, layer: string) => {
    await packs.keep(code({ identity: identityOf(layer, 512) }), moduleFor(START), seenOf(45));
    await pause();
  };
  const packs = await visit();
  for (const layer of layers.slice(0, 5)) await keep(packs, layer);
  // The oldest one is in use again.
  assert.equal((await load(await visit(), [layers[0]])).length, 1);
  await pause();
  await keep(await visit(), layers[5]);
  const last = await visit();
  const left = await Promise.all(layers.map(async (layer) => (await load(last, [layer])).length));
  assert.deepEqual(left, [1, 0, 1, 1, 1, 1]);
});

test('all of them can go, and new ones are kept again', async (t) => {
  const place = temporaryFolder(t);
  const packs = await Packs.open(builds[0], place);
  await packs.keep(code(), moduleFor(START), seen);
  await packs.keep(code(), moduleFor(START + 4096), seen);
  assert.ok(packs.size > 0);
  await packs.clear();
  const [build] = readdirSync(place);
  assert.deepEqual([packs.size, readdirSync(join(place, build))], [0, []]);
  await packs.keep(code(), moduleFor(START), seen);
  assert.equal((await load(await Packs.open(builds[0], place), [LAYER])).length, 1);
});

test('another build of the translator does not use them, and old ones go', async (t) => {
  const place = temporaryFolder(t);
  const packs = await Packs.open(builds[0], place);
  await packs.keep(code(), moduleFor(START), seen);
  const [build] = readdirSync(place);
  assert.deepEqual(await load(await Packs.open(builds[1], place), [LAYER]), []);
  assert.equal(readdirSync(place).length, 2, 'another worktree may still use the first one');
  const twoDaysAgo = Date.now() / 1000 - 2 * 24 * 3600;
  utimesSync(join(place, build), twoDaysAgo, twoDaysAgo);
  await Packs.open(builds[1], place);
  assert.ok(!readdirSync(place).includes(build));
});

test('a pack that is broken goes', async (t) => {
  const place = temporaryFolder(t);
  const packs = await Packs.open(builds[0], place);
  const { pack: name } = await packs.keep(code(), moduleFor(START), seen);
  await packs.keep(code(), moduleFor(START + 4096), seen);
  const [build] = readdirSync(place);
  writeFileSync(join(place, build, name), 'nothing');
  const next = await Packs.open(builds[0], place);
  assert.equal((await load(next, [LAYER])).length, 1);
  assert.deepEqual(readdirSync(join(place, build)).includes(name), false);
  assert.equal((await next.keep(code(), moduleFor(START), seen)).pack, name);
});

test('without room on the disk, the translation is there for this visit', async (t) => {
  const place = temporaryFolder(t);
  const packs = await Packs.open(builds[0], place);
  rmSync(join(place, readdirSync(place)[0]), { recursive: true });
  const { module } = await packs.keep(code(), moduleFor(START), seen);
  assert.ok(module instanceof WebAssembly.Module);
});

test('two machines can write at the same time', async (t) => {
  const place = temporaryFolder(t);
  const machines = await Promise.all([0, 1, 2].map(() => Packs.open(builds[0], place)));
  const kept = await Promise.all(machines.map((packs, index) => packs.keep(code(), moduleFor(START + 4096 * index), seen)));
  assert.equal(new Set(kept.map(({ pack }) => pack)).size, 1);
  // Only one is on the disk, but each machine has what it has translated.
  const firstRegions = kept.map(({ module }) => new Uint32Array(WebAssembly.Module.customSections(module, 'regions')[0])[0]);
  assert.deepEqual(firstRegions, [0, 1, 2].map((index) => START + 4096 * index));
  assert.equal((await load(await Packs.open(builds[0], place), [LAYER])).length, 1);
});
