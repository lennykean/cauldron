// What people can do when the files of a volume do not make sense any more: read what happened, and
// get out what is left. images/crates/wci-images/tests/rescue.rs tries every kind of damage.
//   node --test test/damage.test.ts
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, truncateSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { RuntimeError } from '../src/types.ts';
import { setUp as setUpImage, startRig } from './storage/image.ts';
import { Packages } from './storage/packages.ts';

const read = async (path: string) => new Uint8Array(readFileSync(new URL(`../../kernel/build/${path}`, import.meta.url)));
const FILES = 3000;

/** A folder with a volume that has some packages in it, and the index of that volume. */
async function setUp(t: TestContext): Promise<{ folder: string; index: string }> {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-damage-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const packages = await Packages.open(read, { folder });
  await packages.run(FILES, 'install');
  await packages.stop();
  return { folder, index: join(folder, 'volume-project.index') };
}

/** A machine that does not need this volume. */
async function openAnother(t: TestContext, folder: string): Promise<Packages> {
  const packages = await Packages.open(read, { folder }, {}, 'another');
  t.after(() => packages.stop());
  return packages;
}

/** Changes some bytes in a file. */
function change(path: string, at: number, act: (bytes: Uint8Array) => void, length = 100): void {
  const file = openSync(path, 'r+');
  const bytes = new Uint8Array(length);
  readSync(file, bytes, 0, length, at);
  act(bytes);
  writeSync(file, bytes, 0, length, at);
  closeSync(file);
}

/** Where the newest snapshot of the files begins. */
function newestSnapshot(index: string): number {
  const headers = [0, 4096].map((at) => {
    let header = [0, 0];
    change(index, at, (bytes) => (header = Array.from(new BigInt64Array(bytes.buffer, 8, 2), Number)), 64);
    return header;
  });
  return headers.sort(([a], [b]) => b - a)[0][1];
}

const DAMAGED: Partial<RuntimeError> = {
  kind: 'damaged',
  message:
    'The volume project is damaged and cannot be opened. This repairs it with what can still be read, and keeps the ' +
    'damaged one as project-damaged: docker volume create --opt rescue=project project (volume-project has an incomplete snapshot)',
};

test('a damaged volume says so, and everything is still there', async (t) => {
  const { folder, index } = await setUp(t);
  change(index, newestSnapshot(index) + 5000, (bytes) => bytes.fill(0));
  const before = readFileSync(index);

  const packages = await openAnother(t, folder);
  const { machine } = packages;
  await assert.rejects(packages.with({ volume: 'project' }), DAMAGED);
  const rescued = await machine.rescueVolume('project', 'Rescued');
  assert.ok(rescued.isComplete && rescued.files > FILES, JSON.stringify(rescued));
  assert.ok(Math.abs(Date.now() - rescued.until) < 60_000);
  assert.match(await (await packages.with({ volume: 'Rescued' })).run(FILES, 'verify'), /^verify: 3000 files/);

  // The damaged one stays as it is, until somebody removes it.
  assert.ok(before.equals(readFileSync(index)));
  await assert.rejects(packages.with({ volume: 'project' }), DAMAGED);
  await assert.rejects(machine.rescueVolume('project', 'Rescued'), /There is a volume-\+rescued already/);
  await machine.removeVolume('project');
  await machine.rescueVolume('Rescued', 'project');
  assert.match(await (await packages.with({ volume: 'project' })).run(FILES, 'verify'), /^verify: 3000 files/);
});

const A = 'a'.repeat(64);

test('the files of a container can be repaired, too', async (t) => {
  const { folder, image } = await setUpImage(t);
  const index = join(folder, `container-${A}.index`);
  const first = await startRig(t, { folder });
  const container = await first.create(A, image);
  container.write('/etc/name', 'changed');
  for (let i = 0; i < 200; i++) container.write(`/work/${i}`, `file ${i}`);
  await first.stop();
  // The beginning of its only row, with the record that took `/etc` from the image.
  change(index, newestSnapshot(index), (bytes) => bytes.fill(0), 60);

  const rig = await startRig(t, { folder });
  await assert.rejects(rig.open(A, image), { kind: 'damaged', message: /^The files of the container a+ are damaged and cannot be opened\. .*button that repairs it/ });
  const rescued = await rig.files.rescueContainer(A);
  assert.ok(!rescued.isComplete && rescued.files > 200, JSON.stringify(rescued));
  const again = await rig.open(A, image);
  assert.deepEqual([again.read('/etc/name'), again.read('/etc/other'), again.read('/work/199')], ['changed', 'other', 'file 199']);
  again.write('/etc/name', 'changed again');
});

test('says which files have lost something', async (t) => {
  const { folder, index } = await setUp(t);
  const data = join(folder, 'volume-project.data');
  truncateSync(data, statSync(data).size / 2);
  // It has lost a part, and only a snapshot says for certain that it was there.
  change(index, newestSnapshot(index) + 5000, (bytes) => bytes.fill(0));
  const { machine } = await openAnother(t, folder);
  const { isComplete, incomplete, names } = await machine.rescueVolume('project', 'rescued');
  assert.ok(!isComplete && incomplete > 0);
  assert.ok(names.length > 0 && names.every(({ loss, path }) => loss === 'incomplete' && path.startsWith('node_modules/')), JSON.stringify(names.slice(0, 3)));
});
