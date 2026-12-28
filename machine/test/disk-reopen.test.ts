// Standalone storage rig test for reopening a shared read-only immutable image layer
// across distinct images via ordinary Timeline save/goBack (`disk.open_again`), without
// guest processes or checkpoint code.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openImageStore } from '../src/images.ts';
import { noise, sha256, tar } from './images/registry.ts';
import { configOf, startRig } from './storage/image.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

test('two distinct images sharing a read-only base layer survive Timeline goBack (disk.open_again) and independent container removal', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-disk-reopen-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));

  const unreadA = noise(128_000, 11);
  const unreadB = noise(96_000, 29);
  const store = await openImageStore({ folder });
  let imgA: string;
  let imgB: string;
  try {
    const base = await store.addLayer(
      new Blob([new Uint8Array(tar({ 'etc/base': 'base', 'lib/unread-a': unreadA, 'lib/unread-b': unreadB }))]).stream(),
    );
    const upper = await store.addLayer(
      new Blob([new Uint8Array(tar({ 'etc/upper': 'upper' }))]).stream(),
    );
    imgA = (await store.addImage(configOf([base.digest]))).id;
    imgB = (await store.addImage(configOf([base.digest, upper.digest]))).id;
    assert.notEqual(imgA, imgB);

    const listed = await store.list();
    const recA = listed.find((image) => image.id === imgA);
    const recB = listed.find((image) => image.id === imgB);
    assert.ok(recA && recB);
    assert.deepEqual(recA.layers.map((layer) => layer.digest), [base.digest]);
    assert.deepEqual(recB.layers.map((layer) => layer.digest), [base.digest, upper.digest]);
  } finally {
    store.close();
  }

  const rig = await startRig(t, { folder });
  const a = await rig.create(A, imgA);
  const b = await rig.create(B, imgB);
  assert.equal(a.read('/etc/base'), 'base');
  assert.equal(b.read('/etc/upper'), 'upper');

  // Ordinary Timeline save -> goBack triggers DiskWorker.#standStill -> kernel.disk.open_again().
  const moment = await rig.save();
  a.write('/etc/after', 'temp');
  await rig.goBack(moment);
  await rig.disk.sync();

  const aAfter = rig.find(A, imgA);
  const bAfter = rig.find(B, imgB);
  assert.equal(aAfter.read('/etc/after'), null);
  assert.equal(sha256(aAfter.bytes('/lib/unread-a')!), sha256(unreadA));
  assert.equal(sha256(bAfter.bytes('/lib/unread-a')!), sha256(unreadA));

  // Removing Container B closes its store number while Container A still reads unread bytes from the shared layer.
  await rig.remove(B);
  assert.equal(sha256(aAfter.bytes('/lib/unread-b')!), sha256(unreadB));
  await rig.remove(A);
  await rig.stop();
});
