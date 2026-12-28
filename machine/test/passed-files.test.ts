// Open files that one container passes on to another, through a Unix socket in a volume. They
// outlive their container: node --test test/passed-files.test.ts
import assert from 'node:assert/strict';
import { chmod, cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Machine } from '../src/machine.ts';
import { markRemoved } from '../src/store-copy.ts';
import { takeStores } from '../src/store-stream.ts';
import { openFolder } from '../src/stores-node.ts';
import type { Mount } from '../src/types.ts';
import { Container, sleep, until } from './sandbox.ts';
import { setUp } from './storage/image.ts';
import { Rig, spec, volume } from './storage/rig.ts';

async function startPair(t: TestContext, giverLetter = 'd', takerLetter = 'e') {
  const { folder, image } = await setUp(t);
  const machine = await Machine.start({ storage: { folder }, onLog: (line) => t.diagnostic(line) });
  t.after(async () => {
    await chmod(folder, 0o700).catch(() => {});
    await machine.stop();
  });
  const program = { content: await readFile(new URL('../../kernel/build/programs/sockets.wasm', import.meta.url)), mode: 0o755 };
  const create = async (letter: string, mounts: Mount[] = []) => {
    const container = new Container(machine, spec(letter.repeat(64), image, mounts));
    await machine.create(container.spec);
    await machine.addFiles(container.spec.id, [['/bin/sockets', program]]);
    return container;
  };
  const [giver, taker] = [
    await create(giverLetter, [volume('shared', '/shared')]),
    await create(takerLetter, [volume('shared', '/shared')]),
  ];
  const giving = await giver.start(['/bin/sockets', 'give', '/shared/socket']);
  await giving.shows('ready');
  const taking = await taker.start(['/bin/sockets', 'take', '/shared/socket'], { input: true });
  await taking.shows('taken');
  assert.equal((await giving.result()).code, 0);
  const own = async (at = folder) =>
    (await readdir(at))
      .filter((name) => name.startsWith(`container-${giver.spec.id}`))
      .map((name) => name.replace(giver.spec.id, 'X'))
      .sort();
  const finishTaking = async () => {
    await taking.type('.');
    await taking.shows('used');
    await taking.type('.');
    return taking.result();
  };
  return { machine, folder, image, create, giver, taker, taking, own, finishTaking };
}

test('files of a removed container do not lead into the next one', { timeout: 60_000 }, async (t) => {
  const { create, giver, taker, taking, own } = await startPair(t, 'a', 'b');
  // Removal succeeds right away; its store stays open until the last passed file closes.
  await giver.remove();
  await taking.type('.');
  await taking.shows('used');

  // In the kernel, this one could get the place of the first one.
  const stranger = await create('c');
  const guarding = await stranger.start(['/bin/sockets', 'guard'], { input: true });
  await guarding.shows('ready');
  await taking.type('.');
  assert.deepEqual(await taking.result(), {
    code: 0,
    stdout: 'taken\nused\nthe link leads to the taker\nno processes\nConnection refused\n',
    stderr: '',
  });
  await guarding.type('.');
  assert.equal((await guarding.result()).code, 0);
  await until(async () => (await own()).length === 0, 'giver store files removed');
  for (const container of [taker, stranger]) await container.remove();
});

test('a transient error during deferred deletion does not end the machine and retries', { timeout: 60_000 }, async (t) => {
  const { folder, giver, taker, own, finishTaking } = await startPair(t);
  await giver.remove();

  // Make the folder read-only so the first deferred unlink fails with EACCES.
  await chmod(folder, 0o500);
  try {
    assert.equal((await finishTaking()).code, 0);
    // Let the first deletion attempt fail; the machine must stay alive.
    await sleep(300);
    assert.ok((await own()).length > 0);
  } finally {
    await chmod(folder, 0o700);
  }

  // The machine is still healthy and retries deletion after LOOK_AGAIN (5 s).
  await until(async () => (await own()).length === 0, 'deferred delete retry succeeded', 15);
  await taker.remove();
});

test('a removal that fails while writing the mark loses nothing later', { timeout: 60_000 }, async (t) => {
  const { folder, giver, own, finishTaking } = await startPair(t);
  await chmod(folder, 0o500);
  const failed = await giver.remove().then(() => null, (error: Error) => error);
  await chmod(folder, 0o700);
  assert.ok(failed instanceof Error, 'removal must fail when the folder refuses new files');
  assert.deepEqual(await own(), ['container-X.data', 'container-X.index', 'container-X.json']);
  assert.equal((await finishTaking()).code, 0);
  await sleep(6500);
  assert.deepEqual(await own(), ['container-X.data', 'container-X.index', 'container-X.json']);
});

test('a container whose removal failed can start again and keeps its files', { timeout: 60_000 }, async (t) => {
  const { folder, giver, own, finishTaking } = await startPair(t);
  await chmod(folder, 0o500);
  const failed = await giver.remove().then(() => null, (error: Error) => error);
  await chmod(folder, 0o700);
  assert.ok(failed instanceof Error, 'removal must fail when the folder refuses new files');
  const again = await giver.start(['/bin/sockets', 'guard'], { input: true });
  await again.shows('ready');
  assert.equal((await finishTaking()).code, 0);
  await sleep(1500);
  assert.ok((await own()).includes('container-X.index'), 'the files of a running container must stay');
  await again.type('.');
  assert.equal((await again.result()).code, 0);
});

test('after a crash the next start deletes what waited, and only that', { timeout: 60_000 }, async (t) => {
  const { machine, folder, giver, own } = await startPair(t);
  await giver.remove();
  const stored = await machine.stored();
  assert.ok(stored);
  assert.equal(stored.some(({ kind, id }) => kind === 'other' && id.endsWith('.removed')), false, '.removed belongs to container, not other');
  await machine.sync();
  const copy = await mkdtemp(join(tmpdir(), 'passed-files-crash-'));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(folder, copy, { recursive: true });
  assert.deepEqual(await own(copy), ['container-X.data', 'container-X.index', 'container-X.removed']);
  const before = (await readdir(copy)).filter((name) => /^(container-e|volume-)/.test(name)).sort();
  const next = await Machine.start({ storage: { folder: copy } });
  try {
    assert.deepEqual(await own(copy), []);
    assert.deepEqual((await readdir(copy)).filter((name) => /^(container-e|volume-)/.test(name)).sort(), before);
  } finally {
    await next.stop();
  }
});

test('going back and forth between before and after removal keeps the mark', { timeout: 60_000 }, async (t) => {
  const { machine, giver, own } = await startPair(t);
  const first = await machine.save();
  await giver.remove();
  const second = await machine.save();
  await machine.restore(first.id);
  assert.deepEqual(await own(), ['container-X.data', 'container-X.index', 'container-X.json']);
  await machine.restore(second.id);
  await sleep(300);
  const now = await own();
  assert.ok(now.length === 0 || now.includes('container-X.removed'), `expected empty or marked after restore, got ${now.join(', ')}`);
  await machine.forget(first.id);
  await machine.forget(second.id);
});

test('readStores includes the non-empty removed mark while files wait, and takeStores accepts it', { timeout: 60_000 }, async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await Rig.start({ folder });
  t.after(() => rig.stop());
  const id = 'f'.repeat(64);
  const files = await rig.create(id, image);
  await files.start();
  // Remove while still mounted in the kernel, so deletion defers and writes the 1-byte mark.
  await rig.files.remove(id);
  const moment = await rig.save();
  const sizes = new Map<string, number>();
  await takeStores(rig.files.readStores(moment.number), async (name, piece) => {
    sizes.set(name, (sizes.get(name) ?? 0) + piece.length);
  });
  assert.equal(sizes.get(`container-${id}.removed`), 1, 'removed mark must be present and non-empty in readStores');
  assert.ok((sizes.get(`container-${id}.index`) ?? 0) > 0);
  assert.ok((sizes.get(`container-${id}.data`) ?? 0) >= 0);
  await rig.files.forgetMoment(moment.number);
});

test('markRemoved deletes the mark again if writing its byte fails', { timeout: 30_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'passed-files-mark-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const backing = await openFolder(folder);
  const name = `container-${'a'.repeat(64)}`;
  let closed = false;
  const failing = {
    async open(file: string, access: 'read' | 'change') {
      const store = await backing.open(file, access);
      return {
        size: () => store.size(),
        read: (data: Uint8Array, at: number) => store.read(data, at),
        write: () => { throw new Error('no room'); },
        resize: () => { throw new Error('no room'); },
        flush: () => store.flush(),
        close: () => { closed = true; store.close(); },
      };
    },
    delete: async (file: string) => { await backing.delete(file); },
  };
  await assert.rejects(() => markRemoved(failing, name), /no room/);
  assert.equal(closed, true, 'mark store must be closed before deleting');
  assert.deepEqual(await readdir(folder), [], 'failed mark must not be left behind');
});

test('an empty removed mark left next to a whole container does not delete it on next start', { timeout: 60_000 }, async (t) => {
  const { machine, folder, giver, own, finishTaking } = await startPair(t);
  assert.equal((await finishTaking()).code, 0);
  await machine.stop();
  // Simulate a crash or failed write leaving a 0-byte .removed file next to an intact container.
  await writeFile(join(folder, `container-${giver.spec.id}.removed`), '');
  const next = await Machine.start({ storage: { folder } });
  try {
    assert.deepEqual(await own(), ['container-X.data', 'container-X.index', 'container-X.json']);
    const restored = new Container(next, giver.spec);
    const guard = await restored.start(['/bin/sockets', 'guard'], { input: true });
    await guard.shows('ready');
    await guard.type('.');
    assert.equal((await guard.result()).code, 0);
  } finally {
    await next.stop();
  }
});
