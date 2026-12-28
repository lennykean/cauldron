// Programs that install thousands of packages, while other things happen to their files. This finds
// what only goes wrong when several threads need a file system at the same moment:
//   node --test test/packages.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { sleep } from './sandbox.ts';
import { Packages } from './storage/packages.ts';

const read = async (path: string) => new Uint8Array(readFileSync(new URL(`../../kernel/build/${path}`, import.meta.url)));

function emptyFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-packages-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

async function open(t: TestContext, folder: string): Promise<Packages> {
  const packages = await Packages.open(read, { folder });
  t.after(() => packages.stop());
  return packages;
}

test('several programs go on while everything is made safe', async (t) => {
  const FILES = 5000;
  const folder = emptyFolder(t);
  const packages = await open(t, folder);
  // All of them are in the same file system all the time, and the disk's thread needs it as well.
  const folders = ['a', 'b', 'c', 'd'];
  const others = await Promise.all(folders.map((folder) => packages.with({ folder })));
  let isOver = false;
  const installing = Promise.all(others.map((other) => other.run(FILES, 'install'))).finally(() => (isOver = true));
  installing.catch(() => {});
  let syncs = 0;
  for (; !isOver; syncs++) await packages.machine.sync();
  await installing;
  t.diagnostic(`${syncs} times`);
  for (const other of others) assert.match(await other.run(FILES, 'verify'), /^verify: 5000 files/);
  await packages.stop();

  const again = await open(t, folder);
  for (const folder of folders) {
    assert.match(await (await again.with({ folder })).run(FILES, 'verify'), /^verify: 5000 files/);
  }
});

test('a program goes on while its volume is copied', async (t) => {
  const packages = await open(t, emptyFolder(t));
  const FILES = 20_000;
  let isOver = false;
  const installing = packages.run(FILES, 'install').finally(() => (isOver = true));
  // Looking into them takes longer than the copies, and on a busy PC longer than the program.
  const names: string[] = [];
  const copy = async (name: string) => packages.copy(name).then(() => names.push(name));
  for (let wait = 50; !isOver; wait *= 1.3) {
    await copy(`copy${names.length}`);
    await sleep(wait);
  }
  assert.match(await installing, /^install: 20000 files/);
  await copy('last');
  const counts: number[] = [];
  for (const name of names) {
    // Whatever was there first has to be complete.
    const text = await (await packages.with({ volume: name })).run(FILES, 'verify');
    counts.push(Number(text.match(/^verify: (\d+) files/)![1]));
  }
  t.diagnostic(`There were ${counts.join(', ')} files`);
  assert.deepEqual(counts, counts.toSorted((a, b) => a - b));
  assert.ok(counts.some((count) => count > 0 && count < FILES), 'Nothing was copied in between');
  assert.equal(counts.at(-1), FILES);
});
