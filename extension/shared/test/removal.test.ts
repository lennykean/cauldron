import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, type ContainerSummary, type FileEntry, type Volume } from '@cauldron/api-client';
import { ageOf, alsoRemoved, changedSince, dataOf, removeData, wordsForData, type Clients } from '../src/removal.ts';

const entry = (name: string, modified: number, type: FileEntry['type'] = 'file'): FileEntry => ({ name, type, modified, size: 1, mode: 0o644, user: 0, group: 0 });

test('files that are newer than the project were written here, in any folder', async () => {
  const folders: Record<string, FileEntry[]> = {
    '/app': [entry('compose.yaml', 50), entry('.env', 150), entry('data', 10, 'directory')],
    '/app/data': [entry('notes.db', 200), entry('seed.sql', 20)],
  };
  assert.deepEqual(await changedSince(100, '/app', async (folder) => folders[folder]!), { paths: ['.env', 'data/notes.db'], hasMore: false });
  assert.deepEqual(await changedSince(100, '/', async (folder) => (folder === '/' ? [entry('a', 101)] : [])), { paths: ['a'], hasMore: false });
});

test('a folder that never ends does not keep anybody waiting', async () => {
  let looks = 0;
  const { hasMore } = await changedSince(100, '/', async () => (looks++, [entry('more', 1, 'directory')]));
  assert.ok(hasMore);
  assert.ok(looks <= 2000);
});


const HEX = 'a'.repeat(64);
const AT = '2026-12-24T12:00:00Z';
const BEFORE = Date.parse(AT) - 1000;
const AFTER = Date.parse(AT) + 1000;
const volume = (Name: string, Labels: Volume['Labels'] = null): Volume => ({ Name, Labels, CreatedAt: AT, Driver: 'local', Mountpoint: '' });
const unnamed = (Name = HEX) => volume(Name, { 'com.docker.volume.anonymous': '' });
const container = (name: string, mounts: Record<string, string>) =>
  ({ Id: name, Names: [`/${name}`], Labels: {}, Created: AFTER, Mounts: Object.entries(mounts).map(([Name, Destination]) => ({ Type: 'volume', Name, Destination, Source: '', RW: true })) }) as unknown as ContainerSummary;

/** Volumes with the files at their top, and who uses them. */
function world(volumes: Volume[], containers: ContainerSummary[], files: Record<string, FileEntry[]>) {
  const removed: string[] = [];
  const clients = {
    docker: { volumes: { list: async () => volumes, remove: async (name: string) => void removed.push(name) }, containers: { list: async () => containers } },
    cauldron: {
      files: {
        list: async ({ volume }: { volume: string }) => {
          if (!files[volume]) throw new Error('damaged');
          return files[volume];
        },
      },
      removeVolume: async (name: string, { ifEmpty }: { ifEmpty?: boolean } = {}) => {
        if (ifEmpty) {
          if (!files[name]) throw new ApiError(500, `remove ${name}: damaged`);
          if (files[name].length > 0) throw new ApiError(409, `remove ${name}: volume is not empty`);
        }
        removed.push(name);
      },
    },
  } as unknown as Clients;
  return { clients, removed };
}

test('names what is in a volume without a name, also if a later container has it from an earlier one', async () => {
  // Compose has replaced the container after the file was written.
  const db = container('db', { [HEX]: '/var/lib/data' });
  const { clients, removed } = world([unnamed()], [db], { [HEX]: [entry('rows', AFTER - 500)] });
  const data = await dataOf(clients, [db]);
  assert.deepEqual(wordsForData(data), ['what “db” has in /var/lib/data']);
  await removeData(clients, data, false);
  assert.deepEqual(removed, []);
  await removeData(clients, data, true);
  assert.deepEqual(removed, [HEX]);
});

test('does not ask about files of the image, and does not delete them either', async () => {
  const db = container('db', { [HEX]: '/etc/db' });
  const { clients, removed } = world([unnamed()], [db], { [HEX]: [entry('db.conf', BEFORE)] });
  const data = await dataOf(clients, [db]);
  assert.deepEqual(wordsForData(data), []);
  await removeData(clients, data, false);
  assert.deepEqual(removed, []);
});

test('an empty volume without a name goes, and one that nobody can read stays and is named', async () => {
  const other = 'b'.repeat(64);
  const db = container('db', { [other]: '/data', [HEX]: '/tmp/a' });
  const { clients, removed } = world([unnamed(other), unnamed()], [db], { [HEX]: [] });
  const data = await dataOf(clients, [db]);
  assert.deepEqual(wordsForData(data), ['what “db” has in /data']);
  // Even when the unreadable volume comes first and the engine answers 500, it stays and the empty one still goes.
  await removeData(clients, data, false);
  assert.deepEqual(removed, [HEX]);
});

test('what somebody else uses too is not its data', async () => {
  const [web, api] = [container('web', { shared: '/a', own: '/b' }), container('api', { shared: '/a' })];
  const { clients } = world([volume('shared'), volume('own'), volume('alone')], [web, api], {});
  assert.deepEqual(wordsForData(await dataOf(clients, [web])), ['the volume “own”']);
  assert.deepEqual(wordsForData(await dataOf(clients, [web, api], ({ Name }) => Name === 'alone')), ['the volumes “shared”, “own” and “alone”']);
});

test('nobody knows the age of a volume that was repaired', () => {
  assert.equal(ageOf(volume('a')), Date.parse(AT));
  assert.equal(ageOf(volume('a', { 'cauldron.rescued': 'All files of a' })), 0);
});

test('selecting a named volume leaves data that arrived in an unlisted one after the question', async () => {
  const empty = 'c'.repeat(64);
  const db = container('db', { letters: '/letters', [HEX]: '/books', [empty]: '/empty' });
  const books: FileEntry[] = [];
  const { clients, removed } = world([volume('letters'), unnamed(), unnamed(empty)], [db], { [HEX]: books, [empty]: [] });
  const data = await dataOf(clients, [db]);
  assert.deepEqual(wordsForData(data), ['the volume “letters”']);
  books.push(entry('a late file', BEFORE));
  await removeData(clients, data, true);
  assert.deepEqual(removed, ['letters', empty]);
});

test('a shared anonymous volume does not belong to the selected container', async () => {
  const db = container('db', { letters: '/letters', [HEX]: '/books' });
  const another = container('another', { [HEX]: '/read' });
  const { clients, removed } = world([volume('letters'), unnamed()], [db, another], { [HEX]: [entry('draft', BEFORE)] });
  const data = await dataOf(clients, [db]);
  assert.deepEqual(data.unnamed, []);
  await removeData(clients, data, true);
  assert.deepEqual(removed, ['letters']);
});

test('the editor says which of its two Remove actions removes the other files', async () => {
  const notes = container('notes', { letters: '/letters', [HEX]: '/books' });
  const { clients } = world([volume('letters'), unnamed()], [notes], { [HEX]: [entry('draft', BEFORE)] });
  const data = await dataOf(clients, [notes]);
  assert.equal(alsoRemoved(data), ' This also removes what “notes” has in /books.');
  assert.equal(alsoRemoved(data, 'Remove with Its Data'), ' “Remove with Its Data” also removes what “notes” has in /books.');
});

test('removing an empty anonymous volume uses one engine check and keeps late files', async () => {
  const db = container('db', { [HEX]: '/books' });
  const books: FileEntry[] = [];
  const { clients, removed } = world([unnamed()], [db], { [HEX]: books });
  const data = await dataOf(clients, [db]);
  let listCalls = 0;
  clients.cauldron.files.list = async () => {
    listCalls++;
    const snapshot = [...books];
    // Simulate a write arriving right after a client-side emptiness listing.
    books.push(entry('arrived', AFTER));
    return snapshot;
  };
  books.push(entry('arrived', AFTER));
  await removeData(clients, data, false);
  assert.equal(listCalls, 0, 'must rely on the atomic engine ifEmpty check, not a separate client listing');
  assert.deepEqual(removed, []);
});
