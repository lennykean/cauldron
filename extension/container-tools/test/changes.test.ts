// What VS Code and extensions hear about files that programs change, with an engine that says what the test wants.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { register } from 'node:module';
import { test } from 'node:test';
import type { CauldronClient, EntryChange, FileEntryNews } from '@cauldron/api-client';
import type { DirEntry, PlaceFiles } from '../src/files.ts';

const vscode = `
  export class Uri {
    constructor(scheme, authority, path) { Object.assign(this, { scheme, authority, path }); }
    static from({ scheme, authority = '', path }) { return new Uri(scheme, authority, path); }
    static parse(text) { const [, scheme, authority = '', path] = /^(.*?):(?:\\/\\/([^/]*))?(.*)$/.exec(text); return new Uri(scheme, authority, path); }
    static joinPath(uri, name) { return new Uri(uri.scheme, uri.authority, name === '..' ? uri.path.replace(/\\/[^/]*$/, '') || '/' : uri.path.replace(/\\/$/, '') + '/' + name); }
    with(parts) { return new Uri(parts.scheme ?? this.scheme, this.authority, parts.path ?? this.path); }
    toString() { return this.scheme + (this.authority || this.scheme === 'file' ? '://' + this.authority : ':') + this.path; }
  }
  export class Disposable { constructor(dispose) { this.dispose = dispose; } }
  export const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 };
  export const workspace = { textDocuments: [] };
`;
const address = `data:text/javascript,${encodeURIComponent(vscode)}`;
register(`data:text/javascript,${encodeURIComponent(`export const resolve = (name, context, next) => (name === 'vscode' ? { url: ${JSON.stringify(address)}, shortCircuit: true } : next(name, context));`)}`);
const { Uri, workspace } = await import('vscode');
const { Changes } = await import('../src/changes.ts');
const { workIn } = await import('../src/folders.ts');

/** `say` is a line of the engine, and returns what VS Code has heard because of it. */
function setUp(folders: Record<string, DirEntry[]>) {
  workIn({ container: 'shop', folder: '/shop', volume: undefined } as Parameters<typeof workIn>[0]);
  const lines: ((line: FileEntryNews) => void)[] = [];
  const waiting: FileEntryNews[] = [];
  const read: string[] = [];
  let heard: string[] = [];
  const cauldron = {
    files: {
      changes: async () => (async function* () {
        for (;;) yield waiting.shift() ?? (await new Promise<FileEntryNews>((resolve) => lines.push(resolve)));
      })(),
    },
  } as unknown as CauldronClient;
  const files = {
    async readDirectory(_place: unknown, path: string) {
      read.push(path);
      if (!folders[path]) throw new Error('It is gone');
      return folders[path];
    },
  } as unknown as PlaceFiles;
  const changes = new Changes(cauldron, async () => files, (events) => heard.push(...events.map(({ type, uri }) => `${['', 'changed', 'created', 'deleted'][type]} ${uri.path}`)));
  const deliver = async (line: FileEntryNews) => {
    await new Promise(setImmediate);
    const next = lines.shift();
    if (next) next(line);
    else waiting.push(line);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const news = heard;
    heard = [];
    return news;
  };
  const say = (paths: string[] | null) => deliver({ paths });
  const sayEntries = (entries: EntryChange[] | null, deleted?: string[]) => deliver(deleted ? { entries, deleted } : { entries });
  return { changes, say, sayEntries, read, folders };
}
const file = (name: string, modified: number, size = 1): DirEntry => ({ name, kind: 'file', symlink: false, size, modified });
const dir = (name: string): DirEntry => ({ name, kind: 'directory', symlink: false, size: 0, modified: 0 });
const later = () => Date.now() + 1000;

test('whoever watches a tree hears about a folder that nobody has opened', async () => {
  const { changes, say, folders } = setUp({ '/shop/src': [file('old.ts', 5)] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  assert.deepEqual(await say(null), []);
  folders['/shop/src'] = [file('old.ts', 5), file('new.ts', later())];
  assert.deepEqual(await say(['/shop/src']), ['changed /shop/src', 'changed /shop/src/new.ts']);
  // From now on, it knows what was there.
  folders['/shop/src'] = [file('new.ts', later() + 1), file('third.ts', 7)];
  assert.deepEqual(await say(['/shop/src']), ['changed /shop/src/new.ts', 'created /shop/src/third.ts', 'deleted /shop/src/old.ts']);
});

test('it does not look at what is excluded, or at other places', async () => {
  const { changes, say, read } = setUp({});
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/objects/**', '**/node_modules/*/**'] });
  await say(null);
  assert.deepEqual(await say(['/shop/.git/objects', '/shop/.git/objects/ab', '/shop/web/node_modules/left-pad', '/shop/web/node_modules/left-pad/lib', '/shop2', '/etc']), []);
  assert.deepEqual(read, []);
  await say(['/shop/web/node_modules', '/shop/.git', '/shop']);
  assert.deepEqual(read, ['/shop/web/node_modules', '/shop/.git', '/shop']);
});

test('whoever watches one folder does not hear about those below it', async () => {
  const { changes, say, read } = setUp({ '/shop/src': [file('new.ts', later())] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }));
  await say(null);
  assert.deepEqual(await say(['/shop/src']), []);
  assert.deepEqual(read, []);
});

test('when too much has changed to name it, the tree is news', async () => {
  const { changes, say } = setUp({});
  const watcher = changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  await say(null);
  assert.deepEqual(await say(null), ['changed /shop']);
  watcher.dispose();
});

test('whoever watches a file by its name hears of it, also when too much has changed to name it', async () => {
  const { changes, say, folders } = setUp({ '/shop': [] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.vscode/settings.json' }));
  await say(null);
  // As a program that writes it while another one installs packages. The time can be that of the original.
  folders['/shop/.vscode'] = [file('settings.json', 5)];
  assert.ok((await say(null)).includes('changed /shop/.vscode/settings.json'));
  assert.ok(!(await say(null)).includes('changed /shop/.vscode/settings.json'));
  folders['/shop/.vscode'] = [file('settings.json', 5, 2)];
  assert.ok((await say(null)).includes('changed /shop/.vscode/settings.json'));
  delete folders['/shop/.vscode'];
  assert.ok((await say(null)).includes('deleted /shop/.vscode/settings.json'));
  assert.ok(!(await say(null)).includes('deleted /shop/.vscode/settings.json'));
});

test('it also hears of it when a folder comes with all that is in it', async () => {
  const { changes, say, folders } = setUp({ '/shop': [] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.vscode/settings.json' }));
  await say(null);
  // As `mv` does: only the folder above it is news.
  folders['/shop/.vscode'] = [file('settings.json', 5)];
  assert.deepEqual((await say(['/shop'])).filter((news) => news.endsWith('settings.json')), ['changed /shop/.vscode/settings.json']);
  assert.deepEqual(await say(['/shop/src']), []);
});

test('exact file entries reach tree watchers without listing unseen folders, and honor excludes', async () => {
  const { changes, sayEntries, read } = setUp({});
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/objects/**', '**/node_modules/*/**'] });
  assert.deepEqual(await sayEntries([]), []);
  const burst: EntryChange[] = Array.from({ length: 150 }, (_, i) => ({ kind: 'added', path: `/shop/node_modules/pkg${i}/lib/index.js` }));
  burst.push(
    { kind: 'added', path: '/shop/packages/app/.prettierrc' },
    { kind: 'changed', path: '/shop/.git/objects/ab/1234' },
    { kind: 'deleted', path: '/shop/packages/app/old.prettierrc' },
    { kind: 'added', path: '/etc/outside' },
  );
  assert.deepEqual(await sayEntries(burst), ['created /shop/packages/app/.prettierrc', 'deleted /shop/packages/app/old.prettierrc']);
  assert.deepEqual(read, []);
});

test('named watchers hear exact entries and stay in sync across a later overflow', async () => {
  const { changes, sayEntries, read, folders } = setUp({ '/shop': [] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.vscode/settings.json' }));
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }));
  await sayEntries([]);
  folders['/shop/.vscode'] = [file('settings.json', 5)];
  assert.deepEqual(await sayEntries([
    { kind: 'added', path: '/shop/.vscode/settings.json' },
    { kind: 'added', path: '/shop/top.txt' },
    { kind: 'added', path: '/shop/deep/nested.txt' },
  ]), ['created /shop/.vscode/settings.json', 'created /shop/top.txt']);
  assert.deepEqual(read, ['/shop/.vscode']);
  // On a later overflow, settings.json has not changed again, so it is not reported a second time.
  assert.ok(!(await sayEntries(null)).some((entry) => entry.endsWith('settings.json')));
});

test('after an overflow, it walks watched trees with their excludes and tells every non-excluded file as changed', async () => {
  const { changes, sayEntries, read, folders } = setUp({ '/shop': [] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/objects/**', '**/node_modules/*/**'] });
  await sayEntries([]);
  folders['/shop'] = [dir('node_modules'), dir('packages')];
  folders['/shop/node_modules'] = Array.from({ length: 200 }, (_, i) => dir(`pkg-${i}`));
  for (let i = 0; i < 200; i++) folders[`/shop/node_modules/pkg-${i}`] = [file('index.js', later())];
  folders['/shop/packages'] = [dir('app')];
  folders['/shop/packages/app'] = [file('.prettierrc', later()), file('old.txt', 5)];
  const news = await sayEntries(null);
  assert.ok(news.includes('changed /shop/packages/app/.prettierrc'), `expected .prettierrc in ${JSON.stringify(news)}`);
  assert.ok(news.includes('changed /shop/packages/app/old.txt'), `expected old.txt without time filter in ${JSON.stringify(news)}`);
  assert.ok(!read.some((path) => path.startsWith('/shop/node_modules/pkg-')), `should not read excluded node_modules subdirs: ${read.slice(0, 5)}`);
});

test('moved-in folders are walked with watcher excludes and emit created entries', async () => {
  const { changes, sayEntries, read } = setUp({
    '/shop/packages/moved': [file('.prettierrc', 1_577_836_800_000)],
    '/shop/node_modules/big': [dir('pkg-0')],
    '/shop/node_modules/big/pkg-0': [file('index.js', 5)],
  });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/*/**'] });
  await sayEntries([]);
  const news = await sayEntries([
    { kind: 'moved', path: '/shop/packages/moved' },
    { kind: 'moved', path: '/shop/node_modules/big' },
  ]);
  assert.ok(news.includes('created /shop/packages/moved/.prettierrc'), JSON.stringify(news));
  assert.ok(!read.includes('/shop/node_modules/big/pkg-0'), `should skip excluded moved subtree: ${JSON.stringify(read)}`);
});

// Taken over from gate-267.test.ts.
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('overflow: a file that came with an old time (mv, tar, cp -p, git worktree)', async () => {
  const set = setUp({ '/shop': [dir('packages')], '/shop/packages': [] });
  set.changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/*/**'] });
  await set.sayEntries([]);
  set.folders['/shop/packages'] = [dir('moved')];
  set.folders['/shop/packages/moved'] = [file('.prettierrc', 1_577_836_800_000)];
  const news = await set.sayEntries(null);
  assert.ok(news.some((one) => one.endsWith('.prettierrc')), JSON.stringify(news));
});

test('overflow: a file that is gone, in a folder that nobody has opened', async () => {
  const set = setUp({ '/shop': [dir('app')], '/shop/app': [file('.prettierrc', 5)] });
  set.changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/*/**'] });
  await set.sayEntries([]);
  set.folders['/shop/app'] = [];
  const news = await set.sayEntries(null, ['/shop/app/.prettierrc']);
  assert.ok(news.includes('deleted /shop/app/.prettierrc'), JSON.stringify(news));
});

test('overflow: the line before it was slow to work off, and more lines were waiting behind it', async () => {
  const set = setUp({ '/shop': [dir('src')], '/shop/src': [file('a.ts', 5)], '/shop/app': [] });
  set.changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/*/**'] });
  await set.sayEntries([]);
  set.changes.remember(Uri.from({ scheme: 'file', path: '/shop/src' }), [file('a.ts', 5)]);
  // Reading a folder takes two seconds here, as with a busy machine.
  const entries = set.folders['/shop/src']!;
  const slow = pause(2500).then(() => entries);
  Object.defineProperty(set.folders, '/shop/src', { get: () => slow });
  void set.sayEntries([{ kind: 'changed', path: '/shop/src/a.ts' }]);
  await pause(50);
  void set.sayEntries([{ kind: 'changed', path: '/shop/other' }]);
  // Then too much happens at once, also this file. Its line waits until the slow one is done.
  set.folders['/shop'] = [dir('src'), dir('app')];
  set.folders['/shop/app'] = [file('.prettierrc', Date.now())];
  const late = set.sayEntries(null);
  const early = await late;
  assert.deepEqual(early, [], 'the slow line is not done yet');
  await pause(3200);
  const news = await set.sayEntries([{ kind: 'changed', path: '/shop/last' }]);
  assert.ok(news.some((one) => one.endsWith('.prettierrc')), JSON.stringify(news));
});

test('overflow: walks 5,000 own files with 50 watchers without stalling', async (t) => {
  const folders: Record<string, DirEntry[]> = { '/shop': [dir('node_modules')] };
  folders['/shop/node_modules'] = [dir('pkg-0')];
  folders['/shop/node_modules/pkg-0'] = [file('ignored.js', 1)];
  for (let d = 0; d < 100; d++) {
    folders['/shop']!.push(dir(`dir-${d}`));
    folders[`/shop/dir-${d}`] = Array.from({ length: 50 }, (_, f) => file(`file-${f}.ts`, 1_577_836_800_000));
  }
  const { changes, sayEntries } = setUp(folders);
  for (let i = 0; i < 40; i++) {
    changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/objects/**', '**/node_modules/*/**'] });
  }
  for (let i = 0; i < 10; i++) {
    changes.follow(Uri.from({ scheme: 'file', path: `/shop/dir-${i}` }), { recursive: true, excludes: [`**/tmp-${i}/**`, '**/node_modules/*/**'] });
  }
  await sayEntries([]);
  const started = performance.now();
  const news = await sayEntries(null, ['/shop/dir-0/removed.ts']);
  const elapsed = Math.max(0, performance.now() - started - 20);
  t.diagnostic(`overflow 5,000 files x 50 watchers: ${elapsed.toFixed(1)} ms (${news.length} events)`);
  assert.ok(news.includes('changed /shop/dir-99/file-49.ts'));
  assert.ok(news.includes('deleted /shop/dir-0/removed.ts'));
  assert.ok(!news.some((item) => item.includes('ignored.js')));
  assert.ok(elapsed < 500, `took too long: ${elapsed.toFixed(1)} ms`);
});

test('handles a 16,000-entry batch with 50 watchers and 2,000 known folders without stalling', async (t) => {
  const { changes, sayEntries } = setUp({});
  for (let i = 0; i < 2000; i++) {
    changes.remember(Uri.from({ scheme: 'file', path: `/shop/src/dir-${i}` }), [file('a.ts', 1)]);
  }
  for (let i = 0; i < 40; i++) {
    changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/objects/**', '**/node_modules/*/**'] });
  }
  for (let i = 0; i < 10; i++) {
    changes.follow(Uri.from({ scheme: 'file', path: `/shop/pkg-${i}` }), { recursive: true, excludes: [`**/tmp-${i}/**`, '**/node_modules/*/**'] });
  }
  await sayEntries([]);
  const batch: EntryChange[] = [];
  for (let i = 0; i < 8000; i++) {
    batch.push({ kind: 'added', path: `/shop/node_modules/pkg-${i % 400}/lib/file-${i}.js` });
    batch.push({ kind: 'deleted', path: `/shop/node_modules/pkg-${i % 400}/old/file-${i}.js` });
  }
  batch.push({ kind: 'added', path: '/shop/packages/app/.prettierrc' });
  const started = performance.now();
  const news = await sayEntries(batch);
  // Subtract the 20 ms settle timer inside `deliver`.
  const elapsed = Math.max(0, performance.now() - started - 20);
  t.diagnostic(`16,001 entries x 50 watchers x 2,000 known folders: ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(news, ['created /shop/packages/app/.prettierrc']);
  assert.ok(elapsed < 250, `took too long: ${elapsed.toFixed(1)} ms`);
});

test('A a folder goes with all above it, and somebody watches only that folder', async () => {
  const { changes, sayEntries } = setUp({ '/shop/node_modules/lib/src': [file('a.ts', 5)] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/**'] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/node_modules/lib/src' }), { recursive: true });
  await sayEntries([]);
  // `rm -rf node_modules` is one entry now.
  const news = await sayEntries([{ kind: 'deleted', path: '/shop/node_modules' }]);
  assert.ok(news.some((one) => /^deleted \/shop\/node_modules/.test(one)), `heard only: ${JSON.stringify(news)}`);
  assert.ok(news.includes('deleted /shop/node_modules/lib/src'), `expected deep tree root deleted: ${JSON.stringify(news)}`);
});

test('B a folder comes with all above it, and somebody watches only that folder', async () => {
  const { changes, sayEntries } = setUp({
    '/shop/node_modules': [dir('lib')],
    '/shop/node_modules/lib': [dir('src')],
    '/shop/node_modules/lib/src': [file('a.ts', 5)],
  });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['**/node_modules/**'] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/node_modules/lib/src' }), { recursive: true });
  await sayEntries([]);
  const news = await sayEntries([{ kind: 'moved', path: '/shop/node_modules' }]);
  assert.ok(news.some((one) => /created \/shop\/node_modules\/lib\/src\/a\.ts/.test(one)), `heard only: ${JSON.stringify(news)}`);
});

test('C a folder was read after a file came and before the full list is told', async () => {
  const folders: Record<string, DirEntry[]> = { '/shop': [dir('src')], '/shop/src': [file('one.ts', 5)] };
  const { changes, sayEntries } = setUp(folders);
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  changes.remember(Uri.from({ scheme: 'file', path: '/shop/src' }), folders['/shop/src']!);
  await sayEntries([]);
  // The first line is about one.ts. When the page reads the folder for it, .prettierrc is there already.
  folders['/shop/src'] = [file('one.ts', 6), file('.prettierrc', 6)];
  await sayEntries([{ kind: 'changed', path: '/shop/src/one.ts' }]);
  const news = await sayEntries(null);
  assert.ok(news.some((one) => /\/shop\/src\/\.prettierrc/.test(one)), `heard only: ${JSON.stringify(news)}`);
});

test('D rm -rf dist, mkdir dist and new files in one batch: the old files go', async () => {
  const folders: Record<string, DirEntry[]> = { '/shop': [dir('dist')], '/shop/dist': [file('old.js', 5)] };
  const { changes, sayEntries } = setUp(folders);
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  changes.remember(Uri.from({ scheme: 'file', path: '/shop' }), folders['/shop']!);
  changes.remember(Uri.from({ scheme: 'file', path: '/shop/dist' }), folders['/shop/dist']!);
  await sayEntries([]);
  folders['/shop/dist'] = [file('new.js', 6)];
  const news = await sayEntries([{ kind: 'changed', path: '/shop/dist' }, { kind: 'added', path: '/shop/dist/new.js' }]);
  assert.ok(news.some((one) => /deleted \/shop\/dist(\/old\.js)?$/.test(one)), `heard only: ${JSON.stringify(news)}`);
});

test('E rm -rf dist and mv dist.new dist in one batch: the old files go', async () => {
  const folders: Record<string, DirEntry[]> = { '/shop': [dir('dist')], '/shop/dist': [file('old.js', 5)] };
  const { changes, sayEntries } = setUp(folders);
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  changes.remember(Uri.from({ scheme: 'file', path: '/shop' }), folders['/shop']!);
  changes.remember(Uri.from({ scheme: 'file', path: '/shop/dist' }), folders['/shop/dist']!);
  await sayEntries([]);
  folders['/shop/dist'] = [file('new.js', 6)];
  const news = await sayEntries([{ kind: 'moved', path: '/shop/dist' }]);
  assert.ok(news.some((one) => /deleted \/shop\/dist(\/old\.js)?$/.test(one)), `heard only: ${JSON.stringify(news)}`);
  assert.ok(news.includes('created /shop/dist/new.js'), `heard only: ${JSON.stringify(news)}`);
});

test('only watcher, open tab, nested known folder, and overflow deleted ancestor all hear about folder deletion or replacement', async () => {
  const folders: Record<string, DirEntry[]> = {
    '/shop': [dir('dist'), dir('vendor')],
    '/shop/dist': [dir('sub')],
    '/shop/dist/sub': [file('deep.js', 5)],
    '/shop/vendor/pkg': [file('config.json', 5)],
  };
  const { changes, sayEntries } = setUp(folders);
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/vendor/pkg/config.json' }));
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/vendor/pkg' }), { recursive: true });
  changes.remember(Uri.from({ scheme: 'file', path: '/shop/dist' }), folders['/shop/dist']!);
  changes.remember(Uri.from({ scheme: 'file', path: '/shop/dist/sub' }), folders['/shop/dist/sub']!);
  const openDoc = { uri: Uri.from({ scheme: 'file', path: '/shop/vendor/pkg/open.ts' }) };
  (workspace.textDocuments as unknown[]).push(openDoc);
  try {
    await sayEntries([]);
    // Deleting ancestor /shop/vendor notifies the named watcher, deep tree watcher, and open tab below it.
    delete folders['/shop/vendor/pkg'];
    const delNews = await sayEntries([{ kind: 'deleted', path: '/shop/vendor' }]);
    assert.ok(delNews.includes('deleted /shop/vendor/pkg/config.json'), `only watcher silent: ${JSON.stringify(delNews)}`);
    assert.ok(delNews.includes('deleted /shop/vendor/pkg'), `deep tree silent: ${JSON.stringify(delNews)}`);
    assert.ok(delNews.includes('deleted /shop/vendor/pkg/open.ts'), `open tab silent: ${JSON.stringify(delNews)}`);

    // Replacing /shop/dist where /shop/dist/sub disappears notifies /shop/dist/sub as deleted.
    folders['/shop/dist'] = [file('fresh.js', 6)];
    delete folders['/shop/dist/sub'];
    const repNews = await sayEntries([{ kind: 'changed', path: '/shop/dist' }, { kind: 'added', path: '/shop/dist/fresh.js' }]);
    assert.ok(repNews.includes('deleted /shop/dist/sub'), `nested known folder silent: ${JSON.stringify(repNews)}`);

    // Same ancestor deletion delivered via overflow `deleted` list.
    const ovfNews = await sayEntries(null, ['/shop/vendor']);
    assert.ok(ovfNews.includes('deleted /shop/vendor/pkg'), `overflow ancestor tree silent: ${JSON.stringify(ovfNews)}`);
    assert.ok(ovfNews.includes('deleted /shop/vendor/pkg/open.ts'), `overflow ancestor open tab silent: ${JSON.stringify(ovfNews)}`);
  } finally {
    (workspace.textDocuments as unknown[]).pop();
  }
});

test('tabs with something else than a file do not hold it up, and are no news', async () => {
  if (!process.env.IS_APART) {
    // In a process of its own: a loop without an end also stops the clock of a test.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const { status, signal, stdout } = spawnSync(process.execPath, ['--test-name-pattern=^tabs with', import.meta.filename], { env: { ...env, IS_APART: '1' }, timeout: 15_000, encoding: 'utf8' });
    return assert.equal(status, 0, signal ? 'It does not end' : stdout);
  }
  const { changes, sayEntries } = setUp({ '/shop': [dir('new')], '/shop/new': [file('a.js', 5)] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true });
  // The box for the message of a commit, a file that nobody has saved, one without a path, and an older version.
  const others = [['vscode-scm', 'git/scm0/input'], ['untitled', 'Untitled-1'], ['output', ''], ['git', '/shop/new/a.js']].map(([scheme, path]) => ({ uri: Uri.from({ scheme: scheme!, path: path! }) }));
  (workspace.textDocuments as unknown[]).push(...others);
  try {
    await sayEntries([]);
    assert.deepEqual(await sayEntries([{ kind: 'moved', path: '/shop/new' }]), ['created /shop/new', 'created /shop/new/a.js']);
    assert.deepEqual(await sayEntries([{ kind: 'changed', path: '/shop/new' }]), ['changed /shop/new']);
  } finally {
    (workspace.textDocuments as unknown[]).splice(-others.length);
  }
});

test('non-recursive directory watcher hears direct children on exact change, overflow, and moved-in directory', async () => {
  const folders: Record<string, DirEntry[]> = {
    '/shop': [dir('config')],
    '/shop/config': [file('settings.json', 5), file('state.json', 5), dir('sub')],
    '/shop/config/sub': [file('nested.json', 5)],
  };
  const { changes, sayEntries } = setUp(folders);
  // Generic non-recursive watcher on /shop/config (e.g. RelativePattern('/shop/config', '*')), with no tree watcher covering it.
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/config' }), { recursive: false });
  await sayEntries([]);

  // Exact change to a direct child reports the real file path (not a parent or invented path), and skips deeper descendants.
  const exact = await sayEntries([
    { kind: 'changed', path: '/shop/config/settings.json' },
    { kind: 'changed', path: '/shop/config/sub/nested.json' },
  ]);
  assert.deepEqual(exact, ['changed /shop/config/settings.json']);

  // Overflow reports direct children of the watched directory (not only the directory itself), without descending into sub/.
  folders['/shop/config'] = [file('settings.json', 6), file('state.json', 6), dir('sub')];
  const ovf = await sayEntries(null);
  assert.ok(ovf.includes('changed /shop/config/settings.json'), `overflow missed direct child: ${JSON.stringify(ovf)}`);
  assert.ok(ovf.includes('changed /shop/config/state.json'), `overflow missed second direct child: ${JSON.stringify(ovf)}`);
  assert.ok(!ovf.includes('changed /shop/config/sub/nested.json'), `overflow descended below shallow watcher: ${JSON.stringify(ovf)}`);

  // Moving a directory into place at the watched path reports its direct children.
  folders['/shop/config'] = [file('fresh.json', 7)];
  const moved = await sayEntries([{ kind: 'moved', path: '/shop/config' }]);
  assert.ok(moved.includes('created /shop/config/fresh.json'), `moved dir missed direct child: ${JSON.stringify(moved)}`);
});

test('Git watchers receive real paths, refs changes, overflow wakeups, and zero directory lists on normal batches', async () => {
  const folders: Record<string, DirEntry[]> = {
    '/shop': [dir('.git'), dir('node_modules')],
    '/shop/.git': [file('HEAD', 5), file('config', 5), file('index', 5), dir('refs'), dir('worktrees'), dir('objects'), dir('logs')],
    '/shop/.git/refs': [dir('heads'), dir('tags'), dir('remotes')],
    '/shop/.git/refs/heads': [file('main', 5)],
    '/shop/.git/refs/tags': [],
    '/shop/.git/refs/remotes': [],
    '/shop/.git/worktrees': [],
  };
  const { changes, sayEntries, read } = setUp(folders);
  // Same four watchers VS Code's Git extension + overrides.ts register: workspace tree, shallow .git, shallow .git/worktrees, and .git/refs tree.
  changes.follow(Uri.from({ scheme: 'file', path: '/shop' }), { recursive: true, excludes: ['.git/**'] });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.git' }), { recursive: false });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.git/worktrees' }), { recursive: false });
  changes.follow(Uri.from({ scheme: 'file', path: '/shop/.git/refs' }), { recursive: true });
  await sayEntries([]);
  read.length = 0;

  // 1. Real .git paths (not invented HEAD), refs changes, and 0 readDirectory calls on normal batches.
  const normal = await sayEntries([
    { kind: 'changed', path: '/shop/.git/config' },
    { kind: 'added', path: '/shop/.git/index' },
    { kind: 'deleted', path: '/shop/.git/MERGE_HEAD' },
    { kind: 'changed', path: '/shop/.git/objects/3f/abcd' },
    { kind: 'changed', path: '/shop/.git/logs/HEAD' },
    { kind: 'added', path: '/shop/.git/refs/tags/v1' },
    { kind: 'added', path: '/shop/.git/refs/heads/feat' },
    { kind: 'changed', path: '/shop/.git/refs/remotes/origin/main' },
    { kind: 'added', path: '/shop/node_modules/pkg/index.js' },
  ]);
  assert.deepEqual(read, [], `unexpected readDirectory calls on normal batch: ${JSON.stringify(read)}`);
  assert.ok(normal.includes('changed /shop/.git/config'), `missing real .git/config: ${JSON.stringify(normal)}`);
  assert.ok(!normal.includes('changed /shop/.git/HEAD'), `invented HEAD event: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('created /shop/.git/index'), `missing .git/index: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('deleted /shop/.git/MERGE_HEAD'), `missing .git/MERGE_HEAD: ${JSON.stringify(normal)}`);
  assert.ok(!normal.includes('changed /shop/.git/objects/3f/abcd'), `objects leaked: ${JSON.stringify(normal)}`);
  assert.ok(!normal.includes('changed /shop/.git/logs/HEAD'), `logs leaked: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('created /shop/.git/refs/tags/v1'), `missing tag ref: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('created /shop/.git/refs/heads/feat'), `missing branch ref: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('changed /shop/.git/refs/remotes/origin/main'), `missing remote ref: ${JSON.stringify(normal)}`);
  assert.ok(normal.includes('created /shop/node_modules/pkg/index.js'), `missing workspace file: ${JSON.stringify(normal)}`);

  // 2. Overflow (entries: null, with and without deleted) wakes every watcher, including direct .git children and empty .git/worktrees.
  for (const ovf of [await sayEntries(null), await sayEntries(null, ['/shop/old.ts'])]) {
    assert.ok(ovf.includes('changed /shop'), `workspace tree silent on overflow: ${JSON.stringify(ovf)}`);
    assert.ok(ovf.includes('changed /shop/.git/HEAD'), `shallow .git silent on overflow: ${JSON.stringify(ovf)}`);
    assert.ok(ovf.includes('changed /shop/.git/worktrees'), `empty shallow .git/worktrees silent on overflow: ${JSON.stringify(ovf)}`);
    assert.ok(ovf.includes('changed /shop/.git/refs'), `.git/refs tree silent on overflow: ${JSON.stringify(ovf)}`);
  }
});
