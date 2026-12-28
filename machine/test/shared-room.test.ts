// What pulls and builds write counts for Cauldron's disk too: node --test test/shared-room.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openImageStore } from '../src/images.ts';
import { createRoom, giveBack, GrowingFile, isLeft, setLeft, takenSince } from '../src/shared-room.ts';
import { noise, tar } from './images/registry.ts';

test('giving back space on a large host cannot wrap the shared counter', () => {
  const room = createRoom();
  setLeft(room, 10e12);
  giveBack(room, 4096);
  assert.ok(isLeft(room, 4096));
  assert.equal(takenSince(room), -1);
});

test('several files share the room', () => {
  const room = createRoom();
  assert.ok(isLeft(room, 1e12), 'nobody has measured yet');
  setLeft(room, 10 * 4096);
  const [one, two] = [new GrowingFile(room), new GrowingFile(room)];
  assert.ok(one.take(100));
  assert.ok(one.take(3996), 'this is still in the first block');
  assert.ok(two.take(8 * 4096));
  assert.equal(two.take(2 * 4096), false);
  assert.ok(two.take(4096), 'the refused one has taken nothing');
  assert.equal(takenSince(room), 10);
  two.drop();
  assert.equal(takenSince(room), -9);
  assert.ok(isLeft(room, 9 * 4096) && !isLeft(room, 9 * 4096 + 1));
});

test('a layer that has no room leaves nothing behind, and one that goes makes room', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-room-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const room = createRoom();
  const store = await openImageStore({ folder, room });
  t.after(() => store.close());
  const layer = () => new Blob([new Uint8Array(tar({ large: noise(3_000_000) }))]).stream();

  setLeft(room, 2e6);
  await assert.rejects(store.addLayer(layer()), /no space left on device/);
  assert.deepEqual(readdirSync(folder).filter((name) => !name.startsWith('images-')), []);
  assert.equal(takenSince(room), 0);

  setLeft(room, 4e6);
  const { digest } = await store.addLayer(layer());
  const taken = takenSince(room);
  assert.ok(taken * 4096 >= 3e6 && taken * 4096 < 3.1e6, `${taken} blocks`);
  await assert.rejects(store.addLayer(new Blob([new Uint8Array(tar({ other: noise(2_000_000) }))]).stream()), /no space/);
  const { id } = await store.addImage(JSON.stringify({ architecture: 'arm64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [digest] } }));
  await store.remove(id);
  assert.ok(Math.abs(takenSince(room) + taken) <= 1);
});
