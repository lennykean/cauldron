import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { archiveOf, sizeOf, unreadableIn } from './archive.ts';
import { chosenFolder, contentsOf, type Contents, type PcFolder } from './folder.ts';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function makeFolder(t: TestContext, files: Record<string, string | Uint8Array> = {}): string {
  const folder = join(mkdtempSync(join(tmpdir(), 'cauldron-folder-')), 'shop');
  t.after(() => rmSync(join(folder, '..'), { recursive: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, '..'), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

/** What a browser would give to a page. */
function choose(folder: string): PcFolder {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile()) return [];
    const path = join(entry.parentPath, entry.name);
    const file = new File([readFileSync(path)], entry.name, { lastModified: Math.floor(statSync(path).mtimeMs) });
    return [Object.defineProperty(file, 'webkitRelativePath', { value: join(basename(folder), relative(folder, path)) })];
  });
  return chosenFolder(files)!;
}

const filesIn = ({ items }: Contents) => items.filter(({ file, path }) => file && !path.startsWith('.git/')).map(({ path }) => path);

test('takes what Git knows, and what no .gitignore names', async (t) => {
  const folder = makeFolder(t, {
    '.gitignore': 'dist/\n*.log\n.env\n!keep.log\n',
    'readme.md': '',
    '.env': 'KEY=1',
    'keep.log': '',
    'huge.log': 'x'.repeat(300_000),
    'small.log': 'x',
    'dist/app.js': '',
    'dist/index.html': '',
    'src/main.ts': '',
    'src/.gitignore': '/generated/*\n!/generated/kept.ts\n',
    'src/generated/a.ts': 'x'.repeat(300_000),
    'src/generated/kept.ts': '',
    'src/dist/b.js': '',
    'private/notes.txt': 'x',
    'api/node_modules/a/index.js': '',
    'api/node_modules/a/node_modules/b/index.js': '',
    'worker/env/pyvenv.cfg': '',
    'worker/env/bin/python': '',
    'worker/main.py': '',
    '.DS_Store': '',
    'src/.DS_Store': '',
  });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, env, stdio: 'pipe' }).toString();
  git('init', '--quiet');
  writeFileSync(join(folder, '.git/info/exclude'), 'private/\n');
  git('add', '.gitignore', 'readme.md', 'src/main.ts');
  // Somebody has wanted this one, although its folder is ignored.
  git('add', '--force', 'dist/index.html');
  const seen: number[] = [];
  const contents = await contentsOf(choose(folder), { onFound: (files) => seen.push(files) });
  assert.equal(contents.bytes, contents.items.reduce((sum, { file }) => sum + (file?.size ?? 0), 0));
  assert.equal(contents.name, 'shop');
  assert.equal(contents.isWorktree, false);
  assert.deepEqual(filesIn(contents), [
    ...['.env', '.gitignore', 'dist/app.js', 'dist/index.html', 'keep.log', 'readme.md', 'small.log'],
    ...['src/.gitignore', 'src/generated/kept.ts', 'src/main.ts', 'worker/main.py'],
  ]);
  assert.deepEqual(contents.left, [
    { path: 'api/node_modules', isFolder: true, reason: 'forThisPc' },
    { path: 'huge.log', isFolder: false, reason: 'ignored' },
    { path: 'private', isFolder: true, reason: 'ignored' },
    { path: 'src/dist', isFolder: true, reason: 'ignored' },
    { path: 'src/generated/a.ts', isFolder: false, reason: 'ignored' },
    { path: 'worker/env', isFolder: true, reason: 'forThisPc' },
  ]);
  assert.ok(contents.items.some(({ path, file }) => path === '.git/HEAD' && file), 'the repository comes along');
  assert.equal(contents.files, contents.items.filter(({ file }) => file).length);
  assert.equal(seen.at(-1), contents.files);

  // Everything that Git would add is there.
  const others = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter((path) => path && !/node_modules|^worker\/env|DS_Store/.test(path));
  assert.deepEqual(others.filter((path) => !filesIn(contents).includes(path)), []);
});

test('an archive has the files with their dates, and knows what can be run', async (t) => {
  const long = `${'long/'.repeat(30)}${'n'.repeat(90)}.txt`;
  const large = new Uint8Array(3_000_001).map((_, i) => (i * 7) % 251);
  const files: Record<string, string | Uint8Array> = {
    'empty': '',
    'exactly': 'x'.repeat(512),
    'large.bin': large,
    'run': '#!/bin/sh\necho hello\n',
    'tool': 'known to Git\n',
    'not-a-tool': '#!/bin/sh\n',
    'übung/naïve café.txt': 'ü',
    [long]: 'far down',
    ...Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`many/${i % 7}/${i}`, String(i).repeat(i)])),
  };
  const folder = makeFolder(t, files);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, env, stdio: 'pipe' });
  chmodSync(join(folder, 'tool'), 0o755);
  git('init', '--quiet');
  git('add', 'tool', 'not-a-tool');
  utimesSync(join(folder, 'empty'), new Date(), new Date('2001-02-03T04:05:06Z'));
  const { items } = await contentsOf(choose(folder));
  const archive = Buffer.from(await new Response(archiveOf(items) as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
  assert.equal(archive.length, sizeOf(items));

  const copy = join(folder, '../copy');
  mkdirSync(copy);
  execFileSync('tar', ['-xpf', '-'], { cwd: copy, input: archive });
  for (const [path, text] of Object.entries(files)) assert.ok(readFileSync(join(copy, path)).equals(Buffer.from(text)), path);
  const mode = (path: string) => (statSync(join(copy, path)).mode & 0o777).toString(8);
  assert.deepEqual(['run', 'tool', 'not-a-tool', 'empty', 'many'].map(mode), ['755', '755', '644', '644', '755']);
  assert.equal(statSync(join(copy, 'empty')).mtime.toISOString(), '2001-02-03T04:05:06.000Z');
  // Only the dates in the index are those of the other files. Git looks again, and finds no difference.
  assert.equal(execFileSync('git', ['diff', '--stat'], { cwd: copy, env }).toString(), '');
});

test('names a file that cannot be read, even after its header has gone out', async () => {
  const file = new File([new Uint8Array(2 * 1024 * 1024)], 'notes');
  const interrupted = Object.assign(file, {
    stream: () => new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(512 * 1024)); },
      pull() { throw new DOMException('The selected file changed', 'NotReadableError'); },
    }),
  });
  const archive = archiveOf([{ path: 'folder/notes', file: interrupted }]);
  await assert.rejects(new Response(archive as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer(), /folder\/notes/);
});

test('a short or overlong read cannot change the position of the next header', async () => {
  for (const size of [12, 2 * 1024 * 1024]) {
    for (const change of [-1, 1]) {
      const data = new Uint8Array(size + change);
      const file = Object.assign(new File([new Uint8Array(size)], 'draft'), {
        arrayBuffer: async () => data.buffer,
        stream: () => new Blob([data]).stream(),
      });
      const archive = archiveOf([{ path: 'draft', file }, { path: 'next' }]);
      await assert.rejects(new Response(archive as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer(), /draft/);
    }
  }
});

test('leaves out what has changed since somebody has chosen the folder', async () => {
  const good = new File(['good'], 'good');
  const gone = Object.assign(new File(['gone'], 'gone'), { arrayBuffer: () => Promise.reject(new DOMException('', 'NotReadableError')) });
  const skipped: string[] = [];
  const archive = await new Response(archiveOf([{ path: 'gone', file: gone }, { path: 'good', file: good }], (path) => skipped.push(path)) as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  assert.deepEqual(skipped, ['gone']);
  assert.ok(archive.startsWith('good\0'));
});

test('a folder that belongs to the repository of another one', async (t) => {
  const contents = await contentsOf(choose(makeFolder(t, { '.git': 'gitdir: /somewhere/else\n', 'a': '' })));
  assert.equal(contents.isWorktree, true);
});

test('stops when nobody wants it any more', async (t) => {
  const folder = choose(makeFolder(t, { a: '', 'b/c': '' }));
  await assert.rejects(contentsOf(folder, { signal: AbortSignal.abort(new Error('enough')) }), /enough/);
});

const denied = async (): Promise<never> => {
  throw new DOMException('The file has changed', 'NotReadableError');
};

test('a file that the browser cannot open is no folder and does not go missing in silence', async () => {
  const { items } = await contentsOf({
    name: 'notes',
    list: async () => [
      { name: 'draft.txt', open: denied },
      { name: 'other.txt', open: async () => new File(['here'], 'other.txt') },
    ],
  });
  assert.deepEqual(items.map(({ path, isUnreadable }) => [path, isUnreadable]), [['draft.txt', true], ['other.txt', undefined]]);
  await assert.rejects(new Response(archiveOf(items) as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer(), /Cannot read draft\.txt/);
});

test('finds every file that cannot be read, however many come before it', async () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ path: `d/${i}`, file: new File(['x'], String(i)) }));
  for (const i of [3, 40, 79]) Object.assign(items[i]!.file, { arrayBuffer: denied });
  assert.deepEqual(await unreadableIn([{ path: 'd' }, ...items]), ['d/3', 'd/40', 'd/79']);
});

test('a link of Git that leads nowhere needs no question', async (t) => {
  const folder = makeFolder(t, { 'a.txt': 'a' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, env, stdio: 'pipe' });
  git('init', '--quiet');
  symlinkSync('nowhere', join(folder, 'link'));
  git('add', '.');
  const chosen = choose(folder);
  const { items } = await contentsOf({ ...chosen, list: async () => [...(await chosen.list()), { name: 'link', open: denied }] });
  assert.equal(items.find(({ path }) => path === 'link')?.file?.size, 0);
  assert.deepEqual(await unreadableIn(items), []);
});
