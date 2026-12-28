import assert from 'node:assert/strict';
import { test } from 'node:test';
import { archiveOf, sizeOf } from '../model/folder/archive.ts';
import { startKit } from './test-kit.ts';

function selected() {
  const changed = Object.assign(new File(['new'], 'draft.txt'), {
    arrayBuffer: () => Promise.reject(new DOMException('The selected file changed', 'NotReadableError')),
  });
  return [
    { path: 'first', file: new File([new Uint8Array(512 * 1024)], 'first') },
    { path: 'draft.txt', file: changed },
  ];
}

test('a new project never says the folder was copied if a file could not be read', async (t) => {
  const { cauldron } = await startKit(t);
  const items = selected();
  const events = await cauldron.environments.create({ name: 'new', from: { folder: 'notes', size: sizeOf(items) }, archive: archiveOf(items), filesOnly: true });
  const result = await Array.fromAsync(events);
  const end = result.at(-1);
  assert.ok(end?.type === 'end' && end.code === 1);
  assert.match(end.error ?? '', /draft\.txt/);
  assert.ok(!result.some(event => event.type === 'step' && event.step === 'files' && event.status === 'done'));
});

test('supplying a folder to an existing project reports the unreadable file and keeps its previous contents', async (t) => {
  const { cauldron: { files }, docker } = await startKit(t);
  const place = { volume: 'existing' };
  await docker.volumes.create({ Name: place.volume });
  const previous = new TextEncoder().encode('previous');
  await files.write(place, '/draft.txt', previous);
  await assert.rejects(files.unpack(place, '/', archiveOf(selected())), /draft\.txt/);
  assert.deepEqual(await files.read(place, '/draft.txt'), previous);
});
