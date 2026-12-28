// Compares the files of a "container" with what Node says about the same folder.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { pack } from '../pack.ts';
import { FileService, SyncFiles, Watching, type Change } from '../src/index.ts';
import { ANSWERED, ASKED, HEADER, LENGTH, STATE, type Seat } from '../src/protocol.ts';

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'sync-files-')));
const news = new SharedArrayBuffer(4);
const bytes = (text: string) => new TextEncoder().encode(text);
const packed = { folder: '/app/packed/one', bytes: new Uint8Array(gunzipSync(pack([{ name: 'a.txt', data: bytes('ä') }, { name: 'empty', data: bytes('') }, { name: 'deep/b.txt', data: bytes('b') }]))) };
const worker = new Worker(new URL('./disk.ts', import.meta.url), { workerData: { root, news, packed }, execArgv: ['--disable-warning=ExperimentalWarning'] });
let files: SyncFiles;

function sit(size = 1 << 16): SyncFiles {
  const { port1, port2 } = new MessageChannel();
  const seat = { questions: port1, answers: new SharedArrayBuffer(size), news };
  worker.postMessage({ ...seat, questions: port2 } satisfies Seat, [port2 as any]);
  (port1 as { unref?(): void }).unref?.();
  return new SyncFiles(seat);
}

/** What the engine was asked for since the last time. */
async function asked(): Promise<string[]> {
  worker.postMessage('asked');
  return (await once(worker, 'message'))[0];
}

/** Like the engine, after something has changed. */
async function tell(paths: string[] | null): Promise<void> {
  const before = Atomics.load(new Int32Array(news), 0);
  worker.postMessage({ paths });
  while (Atomics.load(new Int32Array(news), 0) === before) await new Promise((resolve) => setTimeout(resolve, 5));
}

before(async () => {
  for (const folder of ['app/node_modules/.pnpm/react@19/node_modules/react', 'app/packages/common', 'empty']) fs.mkdirSync(join(root, folder), { recursive: true });
  fs.writeFileSync(join(root, 'app/node_modules/.pnpm/react@19/node_modules/react/index.js'), 'exports.a = 1');
  fs.writeFileSync(join(root, 'app/packages/common/index.ts'), 'export const ä = "✓"');
  fs.writeFileSync(join(root, 'large'), Buffer.alloc(300_000, 'abcdefg'));
  fs.writeFileSync(join(root, 'slow'), 'late');
  fs.symlinkSync('.pnpm/react@19/node_modules/react', join(root, 'app/node_modules/react'));
  fs.symlinkSync('../packages/common', join(root, 'app/node_modules/common'));
  fs.symlinkSync('/app/node_modules/common', join(root, 'absolute'));
  fs.symlinkSync('nowhere', join(root, 'broken'));
  fs.symlinkSync('circle', join(root, 'circle'));
  await once(worker, 'message');
  files = sit();
});
after(async () => {
  await worker.terminate();
  fs.rmSync(root, { recursive: true });
});

const codeOf = (work: () => unknown) => {
  try {
    work();
    return 'no error';
  } catch (error) {
    return (error as { code: string }).code;
  }
};

test('finds files through links, as Node does', () => {
  for (const path of ['/app/node_modules/react/index.js', '/app/node_modules/common/index.ts', '/app/node_modules/../packages/./common//index.ts', '/app/node_modules/react/../react/index.js', '/empty', '/']) {
    const found = files.find(path);
    assert.equal(join(root, found.path).replace(/\/$/, ''), fs.realpathSync(join(root, path)), path);
    if (path !== '/') assert.equal(found.entry.type, fs.statSync(join(root, path)).isDirectory() ? 'directory' : 'file', path);
  }
  assert.equal(files.find('/absolute/index.ts').path, '/app/packages/common/index.ts');
});

test('finds a link itself', () => {
  const { path, entry } = files.find('/app/node_modules/react', { follow: false });
  assert.deepEqual([path, entry.type, entry.target], ['/app/node_modules/react', 'symlink', '.pnpm/react@19/node_modules/react']);
});

test('has the errors of Linux', () => {
  const expected = { '/nothing': 'ENOENT', '/nothing/below': 'ENOENT', '/large/below': 'ENOTDIR', '/broken': 'ENOENT', '/circle': 'ELOOP' };
  for (const [path, code] of Object.entries(expected)) {
    assert.equal(codeOf(() => files.find(path)), code, path);
    assert.equal(codeOf(() => fs.statSync(join(root, path))), code, `Node, ${path}`);
  }
  assert.equal(codeOf(() => files.read('/empty')), 'EISDIR');
  assert.equal(codeOf(() => files.list('/large')), 'ENOTDIR');
});

test('reads files, also larger than the shared memory', () => {
  assert.equal(new TextDecoder().decode(files.read('/app/node_modules/common/index.ts')), 'export const ä = "✓"');
  const small = sit(1000);
  const large = small.read('/large');
  assert.equal(large.length, 300_000);
  assert.ok(Buffer.from(large).equals(fs.readFileSync(join(root, 'large'))));
  assert.deepEqual([...small.list('/')].map(({ name }) => name).sort(), fs.readdirSync(root).sort());
});

test('shows files from a pack among those of the container', () => {
  const names = (path: string) => [...files.list(path)].map(({ name, type }) => `${type} ${name}`).sort();
  assert.deepEqual(names('/app'), ['directory node_modules', 'directory packages', 'directory packed']);
  assert.deepEqual(names('/app/packed'), ['directory one']);
  assert.deepEqual(names('/app/packed/one'), ['directory deep', 'file a.txt', 'file empty']);
  assert.equal(new TextDecoder().decode(files.read('/app/packed/one/a.txt')), 'ä');
  assert.equal(new TextDecoder().decode(files.read('/app/packed/one/deep/b.txt')), 'b');
  assert.equal(files.read('/app/packed/one/empty').length, 0);
  assert.equal(codeOf(() => files.read('/app/packed/one/c.txt')), 'ENOENT');
});

test('asks for each folder once, until it changes', async () => {
  await asked();
  const mine = sit();
  for (let i = 0; i < 3; i++) codeOf(() => mine.find('/app/node_modules/react/package.json'));
  assert.deepEqual((await asked()).filter((question) => question.startsWith('read')), []);

  const heard: Change[] = [];
  mine.onChange((changes) => heard.push(...changes));
  fs.writeFileSync(join(root, 'app/packages/common/new.ts'), '');
  assert.equal(codeOf(() => mine.find('/app/packages/common/new.ts')), 'ENOENT', 'nobody has said anything yet');
  await tell(['/app/packages/common']);
  assert.equal(mine.find('/app/packages/common/new.ts').entry.size, 0);
  assert.deepEqual(heard.map(({ folder, before }) => [folder, [...before.keys()]]), [['/app/packages/common', ['index.ts']]]);
  assert.deepEqual(await asked(), ['list /app/packages/common']);
});

test('tells which files have changed', async () => {
  const mine = sit();
  const watching = new Watching(mine);
  const heard: string[] = [];
  const stop = watching.folder('/app', { recursive: true }, (event, path) => heard.push(`${event} ${path}`));
  watching.folder('/app/node_modules/common', {}, (event, path) => heard.push(`through the link: ${event} ${path}`));
  const next = async (paths: string[] | null) => {
    heard.length = 0;
    await tell(paths);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return [...heard].sort();
  };

  // Nobody has looked into this folder yet.
  fs.mkdirSync(join(root, 'app/src'));
  assert.deepEqual(await next(['/app', '/app/src']), ['rename /app/src']);
  mine.list('/app/src');
  fs.writeFileSync(join(root, 'app/src/a.ts'), 'a');
  assert.deepEqual(await next(['/app/src']), ['rename /app/src/a.ts']);
  fs.writeFileSync(join(root, 'app/src/a.ts'), 'abc');
  assert.deepEqual(await next(['/app/src']), ['change /app/src/a.ts']);
  // Deleting and recreating a file with the same size is a new file identity: must emit 'rename' (as npm/pnpm do).
  fs.rmSync(join(root, 'app/src/a.ts'));
  fs.writeFileSync(join(root, 'app/src/a.ts'), 'xyz');
  assert.deepEqual(await next(['/app/src']), ['rename /app/src/a.ts']);
  // Atomic replacement in the exact same millisecond with identical size and mtime must also emit 'rename'.
  const before = fs.statSync(join(root, 'app/src/a.ts'));
  const tmp = join(root, 'app/src/.a.ts.tmp');
  fs.writeFileSync(tmp, '123');
  fs.utimesSync(tmp, before.atime, before.mtime);
  fs.renameSync(tmp, join(root, 'app/src/a.ts'));
  assert.notEqual(fs.statSync(join(root, 'app/src/a.ts')).ino, before.ino);
  assert.deepEqual(await next(['/app/src']), ['rename /app/src/a.ts']);
  fs.writeFileSync(join(root, 'app/packages/common/b.ts'), '');
  assert.deepEqual(await next(['/app/packages/common']), ['rename /app/packages/common/b.ts', 'through the link: rename /app/packages/common/b.ts']);
  // The engine says this if there are too many.
  fs.rmSync(join(root, 'app/src/a.ts'));
  assert.deepEqual(await next(null), ['rename /app/src/a.ts']);
  fs.rmdirSync(join(root, 'app/src'));
  assert.deepEqual(await next(['/app', '/app/src']), ['rename /app/src']);

  stop();
  fs.rmSync(join(root, 'app/packages/common/b.ts'));
  assert.deepEqual(await next(['/app/packages/common']), ['through the link: rename /app/packages/common/b.ts']);
  assert.throws(() => watching.folder('/nothing', {}, () => {}), { code: 'ENOENT' });
});

test('many individual folder, entry, and path-scoped poll watches stay scoped on unrelated changes', async () => {
  const count = 120;
  for (let i = 0; i < count; i++) {
    fs.mkdirSync(join(root, `many/d${i}`), { recursive: true });
    fs.writeFileSync(join(root, `many/d${i}/a.txt`), 'x');
  }
  await tell(['/']);
  const mine = sit();
  const watching = new Watching(mine);
  const heard: string[] = [];
  let pollRuns = 0;
  const stops: (() => void)[] = [];
  for (let i = 0; i < count; i++) {
    const dir = `/many/d${i}`;
    stops.push(watching.folder(dir, {}, (event, path) => heard.push(`dir:${event} ${path}`)));
    stops.push(watching.poll(() => pollRuns++, `${dir}/missing.txt`));
  }
  await asked();
  fs.writeFileSync(join(root, 'many/d0/a.txt'), 'changed');
  await tell(['/many/d0']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pollRuns, 0, 'unrelated sibling change should not wake polls for missing.txt');
  assert.deepEqual(heard.sort(), ['dir:change /many/d0/a.txt']);
  assert.deepEqual(await asked(), ['list /many/d0']);

  fs.writeFileSync(join(root, 'many/d0/missing.txt'), 'born');
  await tell(['/many/d0']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pollRuns, 1, 'only the poll for the created file should run');
  assert.deepEqual(await asked(), ['list /many/d0']);

  // Single-entry watchers also stay scoped on unrelated changes.
  heard.length = 0;
  for (let i = 0; i < count; i++) {
    stops.push(watching.entry(`/many/d${i}/a.txt`, (event, path) => heard.push(`entry:${event} ${path}`)));
  }
  await asked();
  fs.writeFileSync(join(root, 'many/d0/a.txt'), 'changed-again');
  await tell(['/many/d0']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(heard.sort(), ['dir:change /many/d0/a.txt', 'entry:change /many/d0/a.txt']);
  assert.deepEqual(await asked(), ['list /many/d0']);

  // Deleting a watched folder itself notifies its entry watcher.
  heard.length = 0;
  stops.push(watching.entry('/many/d1', (event, path) => heard.push(`self:${event} ${path}`)));
  fs.rmSync(join(root, 'many/d1'), { recursive: true });
  await tell(['/many', '/many/d1']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(heard.includes('self:rename /many/d1'), `expected self rename, got ${heard.join(', ')}`);
  assert.ok(heard.includes('entry:rename /many/d1/a.txt'), `expected child entry rename, got ${heard.join(', ')}`);

  // A path-scoped poll follows late-created parent folders.
  let lateRuns = 0;
  stops.push(watching.poll(() => lateRuns++, '/many/late/sub/file.txt'));
  fs.mkdirSync(join(root, 'many/late/sub'), { recursive: true });
  await tell(['/many']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(lateRuns >= 1);
  const beforeWrite = lateRuns;
  fs.writeFileSync(join(root, 'many/late/sub/file.txt'), 'hi');
  await tell(['/many/late/sub']);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lateRuns, beforeWrite + 1, 'poll should follow newly created ancestor folder');

  for (const stop of stops) stop();
});

test('sees its own changes at once', () => {
  files.createFolder('/made/by/me');
  files.write('/made/by/me/a.txt', new TextEncoder().encode('one'));
  files.write('/app/node_modules/common/through-a-link.ts', new TextEncoder().encode('two'));
  assert.equal(fs.readFileSync(join(root, 'app/packages/common/through-a-link.ts'), 'utf8'), 'two');
  assert.equal(files.find('/made/by/me/a.txt').entry.size, 3);
  files.move('/made/by/me/a.txt', '/made/b.txt');
  assert.equal(codeOf(() => files.find('/made/by/me/a.txt')), 'ENOENT');
  assert.equal(new TextDecoder().decode(files.read('/made/b.txt')), 'one');
  files.remove('/app/node_modules/common');
  assert.ok(fs.existsSync(join(root, 'app/packages/common/index.ts')), 'only the link is gone');
  assert.equal(codeOf(() => files.find('/app/node_modules/common')), 'ENOENT');
});

test('does not mix up a late answer with the next one', async () => {
  const { port1, port2 } = new MessageChannel();
  const seat = { questions: port1, answers: new SharedArrayBuffer(1 << 16), news };
  worker.postMessage({ ...seat, questions: port2 } satisfies Seat, [port2 as any]);
  const impatient = new SyncFiles(seat, { patience: 700 });
  assert.equal(codeOf(() => impatient.read('/slow')), 'EIO');
  assert.equal(new TextDecoder().decode(impatient.read('/made/b.txt')), 'one');
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.equal(new TextDecoder().decode(impatient.read('/made/b.txt')), 'one');
  port1.close();
});

test('pipelines depth-first directory walks concurrently while staying bounded', async () => {
  const tree = new Map<string, string[]>();
  const pkgs = Array.from({ length: 20 }, (_, i) => `pkg-${String(i).padStart(2, '0')}`);
  tree.set('/nm', pkgs);
  for (const pkg of pkgs) {
    tree.set(`/nm/${pkg}`, ['dist']);
    tree.set(`/nm/${pkg}/dist`, ['a', 'b']);
    tree.set(`/nm/${pkg}/dist/a`, []);
    tree.set(`/nm/${pkg}/dist/b`, []);
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const service = new FileService(
    {
      async list(_place, path) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return (tree.get(path) ?? []).map((name) => ({ name, type: 'directory' as const, size: 0, mode: 0o755, user: 0, group: 0, modified: 0 }));
      },
      read: async () => new Uint8Array(),
      write: async () => {},
      createFolder: async () => {},
      move: async () => {},
      remove: async () => {},
      changes: async () => new ReadableStream({ start(c) { c.enqueue({ paths: [] }); } }),
    },
    { container: 'x' },
    new SharedArrayBuffer(4),
  );
  await service.start();
  const { port1, port2 } = new MessageChannel();
  const answers = new SharedArrayBuffer(1 << 16);
  const numbers = new Int32Array(answers, 0, HEADER / 4);
  service.serve({ questions: port2 as unknown as MessagePort, answers, news: new SharedArrayBuffer(4) });
  let seq = 0;
  const askList = async (path: string) => {
    const number = ++seq;
    Atomics.store(numbers, ASKED, number);
    Atomics.store(numbers, STATE, 0);
    port1.postMessage({ ask: 'list', path, number });
    while (Atomics.load(numbers, STATE) === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(Atomics.load(numbers, STATE), ANSWERED);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(answers, HEADER, numbers[LENGTH]!))) as { name: string }[];
  };
  try {
    const walk = async (dir: string) => {
      for (const { name } of await askList(dir)) await walk(`${dir}/${name}`);
    };
    await walk('/nm');
    assert.ok(maxInFlight >= 8, `expected concurrent DFS prefetching, got maxInFlight=${maxInFlight}`);
  } finally {
    port1.close();
    service.close();
  }
});

test('poll hears when a file behind a link changes, and when a link on the way leads elsewhere', async () => {
  for (const folder of ['link-test/one', 'link-test/two', 'link-test/rel1', 'link-test/rel2']) {
    fs.mkdirSync(join(root, folder), { recursive: true });
  }
  fs.writeFileSync(join(root, 'link-test/two/real.json'), '1');
  fs.symlinkSync('../two/real.json', join(root, 'link-test/one/link.json'));
  fs.writeFileSync(join(root, 'link-test/rel1/config.json'), '1');
  fs.writeFileSync(join(root, 'link-test/rel2/config.json'), '22');
  fs.symlinkSync('rel1', join(root, 'link-test/current'));
  await tell(['/', '/link-test']);

  const watchFile = (watching: Watching, mine: SyncFiles, path: string) => {
    const heard: string[] = [];
    const look = () => {
      try {
        return `${mine.find(path).entry.size}`;
      } catch {
        return 'gone';
      }
    };
    let last = look();
    watching.poll(() => {
      const now = look();
      if (now !== last) heard.push(`${last} -> ${now}`);
      last = now;
    }, path);
    return heard;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  const mine1 = sit();
  const heard1 = watchFile(new Watching(mine1), mine1, '/link-test/one/link.json');
  fs.appendFileSync(join(root, 'link-test/two/real.json'), 'x');
  await tell(['/link-test/two']);
  await settle();
  assert.deepEqual(heard1, ['1 -> 2']);

  const mine2 = sit();
  const heard2 = watchFile(new Watching(mine2), mine2, '/link-test/current/config.json');
  fs.symlinkSync('rel2', join(root, 'link-test/next'));
  fs.renameSync(join(root, 'link-test/next'), join(root, 'link-test/current'));
  await tell(['/link-test']);
  await settle();
  assert.deepEqual(heard2, ['1 -> 2']);

  // Also hears through `..` after a symlink (following links before resolving `..`, as Linux does).
  const mine3 = sit();
  const heard3 = watchFile(new Watching(mine3), mine3, '/link-test/current/../rel1/config.json');
  fs.appendFileSync(join(root, 'link-test/rel1/config.json'), 'z');
  await tell(['/link-test/rel1']);
  await settle();
  assert.deepEqual(heard3, ['1 -> 2']);
});

test('the read-ahead still helps after folders that nobody wanted', async () => {
  const tree = new Map<string, string[]>();
  const names = (count: number) => Array.from({ length: count }, (_, i) => `d${i}`);
  tree.set('/first', names(200));
  tree.set('/second', names(100));
  let inFlight = 0;
  let most = 0;
  const service = new FileService(
    {
      async list(_place, path) {
        most = Math.max(most, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return (tree.get(path) ?? []).map((name) => ({ name, type: 'directory' as const, size: 0, mode: 0o755, user: 0, group: 0, modified: 0 }));
      },
      read: async () => new Uint8Array(),
      write: async () => {},
      createFolder: async () => {},
      move: async () => {},
      remove: async () => {},
      changes: async () => new ReadableStream({ start(c) { c.enqueue({ paths: [] }); } }),
    },
    { container: 'x' },
    new SharedArrayBuffer(4),
  );
  await service.start();
  const { port1, port2 } = new MessageChannel();
  const answers = new SharedArrayBuffer(1 << 16);
  const numbers = new Int32Array(answers, 0, HEADER / 4);
  service.serve({ questions: port2 as unknown as MessagePort, answers, news: new SharedArrayBuffer(4) });
  let seq = 0;
  const askList = async (path: string) => {
    const number = ++seq;
    Atomics.store(numbers, ASKED, number);
    Atomics.store(numbers, STATE, 0);
    port1.postMessage({ ask: 'list', path, number });
    while (Atomics.load(numbers, STATE) === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    return numbers[LENGTH];
  };
  try {
    await askList('/first');
    for (const name of ['d0', 'd1', 'd2', 'd3']) {
      await askList(`/first/${name}`);
      await new Promise((r) => setTimeout(r, 60));
    }
    const first = most;
    most = 0;
    await askList('/second');
    for (const name of names(100)) await askList(`/second/${name}`);
    assert.ok(most > 1, `first walk: ${first} side by side, second walk: ${most}`);
  } finally {
    port1.close();
    service.close();
  }
});

test('poll hears when a folder changes permissions', async () => {
  const dir = join(root, 'chmod-dir/sub');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(join(dir, 'a'), 'x');
  await tell(null);
  let count = 0;
  const stop = new Watching(sit()).poll(() => count++, '/chmod-dir/sub');
  try {
    fs.chmodSync(dir, 0o700);
    await tell(['/chmod-dir']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(count, 1);
  } finally {
    stop();
    fs.chmodSync(dir, 0o755);
  }
});

test('a poll goes on after a time in which the container did not answer', async () => {
  const dir = join(root, 'recover-poll/d');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'f'), '1');
  await tell(null);
  let count = 0;
  const stop = new Watching(sit()).poll(() => count++, '/recover-poll/d/f');
  try {
    fs.chmodSync(dir, 0o000);
    await tell(['/recover-poll', '/recover-poll/d']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(join(dir, 'f'), '1234');
    count = 0;
    await tell(['/recover-poll', '/recover-poll/d']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(count >= 1);
    fs.writeFileSync(join(dir, 'f'), '12345');
    count = 0;
    await tell(['/recover-poll/d']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(count, 1);
  } finally {
    stop();
    fs.chmodSync(dir, 0o755);
  }
});

for (const way of ['entry', 'folder'] as const) {
  test(`${way} goes on after a time in which the container did not answer`, async () => {
    const dir = join(root, `recover-${way}/d`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'f'), '1');
    await tell(null);
    const heard: string[] = [];
    const watching = new Watching(sit());
    const listener = (event: string, path: string) => heard.push(`${event} ${path}`);
    const stop = way === 'entry' ? watching.entry(`/recover-${way}/d/f`, listener) : watching.folder(`/recover-${way}/d`, {}, listener);
    try {
      fs.chmodSync(dir, 0o000);
      await tell([`/recover-${way}`, `/recover-${way}/d`]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(heard, [], `${way} should tell nothing on a transient error`);
      fs.chmodSync(dir, 0o755);
      fs.writeFileSync(join(dir, 'f'), '1234');
      await tell([`/recover-${way}`, `/recover-${way}/d`]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(heard.splice(0).length, 1, `${way} should hear the change after recovery`);
      fs.writeFileSync(join(dir, 'f'), '12345');
      await tell([`/recover-${way}/d`]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(heard.length, 1, `${way} should keep hearing later changes`);
    } finally {
      stop();
      fs.chmodSync(dir, 0o755);
    }
  });
}

test('folder watcher also recovers on its 1 s retry timer without another notification', async () => {
  const dir = join(root, 'recover-timer/d');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'f'), '1');
  await tell(null);
  const heard: string[] = [];
  const stop = new Watching(sit()).folder('/recover-timer/d', {}, (event, path) => heard.push(`${event} ${path}`));
  try {
    fs.chmodSync(dir, 0o000);
    await tell(['/recover-timer/d']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(heard, []);
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(join(dir, 'f'), '1234');
    // No tell() here: the 1 s retry timer must pick up the recovered folder by itself.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.deepEqual(heard, ['change /recover-timer/d/f']);
  } finally {
    stop();
    fs.chmodSync(dir, 0o755);
  }
});
