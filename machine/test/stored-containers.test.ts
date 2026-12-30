// Programs in containers whose files are on the disk: node --test test/stored-containers.test.ts
// The programs are those of kernel/programs, so this needs no emulator.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Machine } from '../src/machine.ts';
import type { Place, ProcessHandle } from '../src/types.ts';
import { archive, idOf, outputOf, prepare } from './storage/containers.ts';
import { volume } from './storage/rig.ts';
import type { Entry } from './storage/tar.ts';

/** MAX_CONTAINERS in kernel/babayaga/src/container.rs. */
const ROOM = 64;

test('the kernel forgets containers that do not run when it has no room', { timeout: 120_000 }, async (t) => {
  const { machine, containerOf } = await prepare(t);
  const SCRIPT = ['/programs/launch', '-c', '/programs/echo again >> /number; /programs/cat < /number'];

  const all = Array.from({ length: ROOM + 16 }, (_, index) => index + 1);
  for (const number of all) {
    await machine.create(containerOf(number, SCRIPT));
    await machine.writeFiles({ container: idOf(number) }, '/', archive([{ path: 'number', content: `${number}\n` }]), { keepKind: false });
  }
  // The first ones are not in the kernel any more, and come back.
  for (const number of [1, ROOM, 2, all.length]) {
    assert.equal(await outputOf(await machine.start(containerOf(number, SCRIPT))), `${number}\nagain\n`);
  }
  assert.equal(await outputOf(await machine.start(containerOf(1, SCRIPT))), '1\nagain\nagain\n');

  // Those that run stay.
  const handles: ProcessHandle[] = [];
  for (const number of all.slice(0, ROOM)) handles.push(await machine.start(containerOf(number, ['/programs/cat'], true)));
  const next = containerOf(ROOM + 1, SCRIPT);
  await assert.rejects(machine.start(next), { message: `No more than ${ROOM} containers can run at the same time` });
  const end = (handle: ProcessHandle) => handle.endInput().then(() => outputOf(handle));
  assert.equal(await end(handles.pop()!), '');
  assert.equal(await outputOf(await machine.start(next)), `${ROOM + 1}\nagain\n`);
  assert.equal((await Promise.all(handles.map(end))).join(''), '');

  // Whether or not the kernel knows them, they can go.
  for (const number of all) await machine.remove(idOf(number));
  await assert.rejects(machine.changes(idOf(1)), /There is no container/);
});

/** Reads the lines of `followFiles`. */
async function follow(machine: Machine, place: Place) {
  const reader = (await machine.followFiles(place)).getReader();
  const next = async (): Promise<string[] | null> => {
    const { value, done } = await reader.read();
    if (done) throw new Error('The end');
    const text = new TextDecoder().decode(value);
    assert.match(text, /^[^\n]+\n$/);
    return JSON.parse(text).paths;
  };
  assert.deepEqual(await next(), []);
  const before = new Set<string>();
  return {
    /** Reads until there are all of these folders. The end of the last command can come in the line after it. */
    async sees(...folders: string[]): Promise<void> {
      const seen = new Set<string>();
      while (!folders.every((folder) => seen.has(folder))) (await next())!.forEach((folder) => seen.add(folder));
      assert.deepEqual([...seen].filter((folder) => !folders.includes(folder) && !before.has(folder)), []);
      folders.forEach((folder) => before.add(folder));
    },
    next,
    leave: () => reader.cancel(),
  };
}

test('says in which folders something changes', { timeout: 60_000 }, async (t) => {
  const { machine, containerOf } = await prepare(t);
  const container: Place = { container: idOf(1) };
  const data: Place = { volume: 'data' };
  const run = async (script: string) => outputOf(await machine.start(containerOf(1, ['/programs/launch', '-c', script])));
  await machine.create(containerOf(1, []));
  await machine.writeFiles(container, '/', archive([
    { path: 'work/old', content: 'old' }, { path: 'work/deep/er/file', content: 'x' }, { path: 'data/sub/file', content: 'x' },
  ]), { keepKind: false });

  const all = await follow(machine, container);
  const inVolume = await follow(machine, data);
  await run('/programs/echo new > /work/new');
  await all.sees('/work');
  // Only the contents are different.
  await run('/programs/echo more >> /work/deep/er/file; /programs/echo more >> /data/sub/file');
  await all.sees('/work/deep/er', '/data/sub');
  await inVolume.sees('/sub');
  // The editor in another window.
  await machine.moveFile(container, '/work/old', '/work/deep/old');
  await all.sees('/work', '/work/deep');
  await machine.writeFile(data, '/sub/file', new Blob(['other']).stream(), { uid: 0, gid: 0 });
  await all.sees('/data/sub');
  await inVolume.sees('/sub');
  // What is gone has no path any more.
  await machine.removeFiles(container, '/work/deep');
  await all.sees('/work');

  const many = Array.from({ length: 200 }, (_, index): Entry => ({ path: `many/${index}/file`, content: 'x' }));
  await machine.writeFiles(data, '/', archive(many), { keepKind: false });
  assert.equal(await inVolume.next(), null);
  await inVolume.leave();
  // A program that writes and nobody who follows: nothing is left behind.
  await run('/programs/echo more >> /data/sub/file');

  // From now on, other files can be in there.
  await machine.mount(idOf(1), volume('other', '/other'));
  await assert.rejects(async () => { for (;;) await all.next(); }, /Something else is mounted now/);
  const again = await follow(machine, container);
  await run('/programs/echo new > /work/last');
  await again.sees('/work');
  await machine.remove(idOf(1));
  await assert.rejects(async () => { for (;;) await again.next(); }, /gone/);
});

test('says which files change, also when more than 100 folders change', { timeout: 60_000 }, async (t) => {
  const { machine, containerOf } = await prepare(t);
  const container: Place = { container: idOf(1) };
  const data: Place = { volume: 'data' };
  const run = async (script: string) => outputOf(await machine.start(containerOf(1, ['/programs/launch', '-c', script])));
  await machine.create(containerOf(1, []));
  await machine.writeFiles(data, '/', archive([{ path: 'seed/nested/.prettierrc', content: 'old' }]), { keepKind: false });

  const followEntries = async (place: Place) => {
    const reader = (await machine.followFiles(place, { files: true })).getReader();
    const nextLine = async (): Promise<{ entries: { kind: string; path: string }[] | null; deleted?: string[] }> => {
      const { value, done } = await reader.read();
      if (done) throw new Error('The end');
      const text = new TextDecoder().decode(value);
      assert.match(text, /^[^\n]+\n$/);
      return JSON.parse(text);
    };
    const next = async (): Promise<{ kind: string; path: string }[] | null> => (await nextLine()).entries;
    assert.deepEqual(await next(), []);
    const sees = async (...wanted: string[]) => {
      const seen = new Set<string>();
      while (!wanted.every((item) => seen.has(item))) {
        const batch = await next();
        assert.notEqual(batch, null, `unexpected overflow while waiting for ${wanted.join(', ')}`);
        for (const { kind, path } of batch!) seen.add(`${kind} ${path}`);
      }
    };
    return { next, nextLine, sees, leave: () => reader.cancel() };
  };

  const inContainer = await followEntries(container);
  const inVolume = await followEntries(data);

  // More than 100 folders unpacked at once, alongside a matching file in an unseen folder.
  const many: Entry[] = [
    ...Array.from({ length: 200 }, (_, index): Entry => ({ path: `many/${index}/file`, content: 'x' })),
    { path: 'sub/.prettierrc', content: '{}' },
  ];
  await machine.writeFiles(data, '/', archive(many), { keepKind: false });
  await inVolume.sees('added /sub/.prettierrc');
  await inContainer.sees('added /data/sub/.prettierrc');

  // Modify, overwrite, replace from host, and delete.
  await run('/programs/echo more >> /data/sub/.prettierrc');
  await inVolume.sees('changed /sub/.prettierrc');
  await run('/programs/echo less > /data/sub/.prettierrc');
  await inVolume.sees('changed /sub/.prettierrc');
  await machine.writeFile(data, '/sub/.prettierrc', new Blob(['other']).stream(), { uid: 0, gid: 0 });
  await inVolume.sees('changed /sub/.prettierrc');
  await machine.removeFiles(data, '/sub/.prettierrc');
  await inVolume.sees('deleted /sub/.prettierrc');

  // Moving a populated folder marks the folder itself so the client walks it with its own excludes.
  await machine.moveFile(data, '/seed', '/moved');
  await inVolume.sees('moved /moved');

  // A new file saved through a temporary file in the same batch stays "added", never "changed".
  await machine.writeFile(data, '/atomic.prettierrc', new Blob(['']).stream(), { uid: 0, gid: 0 });
  await machine.writeFile(data, '/atomic.prettierrc.tmp', new Blob(['{"semi":false}']).stream(), { uid: 0, gid: 0 });
  await machine.moveFile(data, '/atomic.prettierrc.tmp', '/atomic.prettierrc', 'replace');
  const atomicBatch = await (async () => {
    const seen: { kind: string; path: string }[] = [];
    while (!seen.some((entry) => entry.path === '/atomic.prettierrc')) {
      const batch = await inVolume.next();
      assert.notEqual(batch, null);
      seen.push(...batch!);
    }
    return seen;
  })();
  assert.deepEqual(atomicBatch.filter((entry) => entry.path.startsWith('/atomic.prettierrc')), [{ kind: 'added', path: '/atomic.prettierrc' }]);

  // Moving and removing 30,000 files produces 0 null lines (moved folder is 1 entry; rmdir collapses deleted children).
  const bigTree: Entry[] = Array.from({ length: 30_000 }, (_, index): Entry => ({ path: `big/d-${Math.floor(index / 200)}/f-${index}`, content: '' }));
  await machine.writeFiles(data, '/', archive(bigTree), { keepKind: false });
  await machine.writeFile(data, '/big-ready.txt', new Blob(['x']).stream(), { uid: 0, gid: 0 });
  for (let i = 0; i < 60; i++) {
    const batch = await inVolume.next();
    if (batch?.some((entry) => entry.path === '/big-ready.txt')) break;
  }
  await machine.moveFile(data, '/big', '/big-moved', 'replace');
  const moveBatch = await inVolume.next();
  assert.notEqual(moveBatch, null, 'moving 30,000 files must not overflow');
  assert.ok(moveBatch!.some((entry) => entry.kind === 'moved' && entry.path === '/big-moved'), JSON.stringify(moveBatch));

  let rmNulls = 0;
  let sawRmRoot = false;
  await machine.removeFiles(data, '/big-moved');
  await machine.writeFile(data, '/rm-done.txt', new Blob(['ok']).stream(), { uid: 0, gid: 0 });
  for (let i = 0; i < 60; i++) {
    const line = await inVolume.nextLine();
    if (line.entries === null) rmNulls++;
    else {
      if (line.entries.some((entry) => entry.kind === 'deleted' && entry.path === '/big-moved')) sawRmRoot = true;
      if (line.entries.some((entry) => entry.path === '/rm-done.txt')) break;
    }
  }
  assert.equal(rmNulls, 0, 'removing 30,000 files must emit 0 null lines');
  assert.ok(sawRmRoot, 'removing 30,000 files must report deleted /big-moved');

  // Exceeding 16,384 entries in one batch emits entries: null WITH deleted paths kept, and subsequent changes still arrive.
  // The files and the removal have to be in the same batch. When the machine looks in between, it is tried again.
  let overflowLine: Awaited<ReturnType<typeof inVolume.nextLine>> = { entries: [] };
  let gone = '';
  for (let attempt = 0; attempt < 10 && !overflowLine.deleted?.includes(gone); attempt++) {
    gone = `/gone-in-overflow-${attempt}.prettierrc`;
    await machine.writeFile(data, gone, new Blob(['bye']).stream(), { uid: 0, gid: 0 });
    await inVolume.sees(`added ${gone}`);
    const overflow: Entry[] = Array.from({ length: 17_000 }, (_, index): Entry => ({ path: `ov-${attempt}/d-${Math.floor(index / 200)}/f-${index}`, content: '' }));
    await Promise.all([
      machine.writeFiles(data, '/', archive(overflow), { keepKind: false }),
      machine.removeFiles(data, gone),
    ]);
    const last = `/ov-${attempt}.txt`;
    await machine.writeFile(data, last, new Blob(['ok']).stream(), { uid: 0, gid: 0 });
    do {
      overflowLine = await inVolume.nextLine();
    } while (overflowLine.entries && !overflowLine.entries.some((entry) => entry.path === last));
  }
  assert.equal(overflowLine.entries, null, 'writing >16,384 entries in one batch must emit entries: null');
  assert.ok(overflowLine.deleted?.includes(gone), `expected deleted file in ${JSON.stringify(overflowLine)}`);
  await machine.writeFile(data, '/after-overflow.txt', new Blob(['ok']).stream(), { uid: 0, gid: 0 });
  await inVolume.sees('added /after-overflow.txt');

  await inVolume.leave();
  await inContainer.leave();
});
