// By-hand folder copies (plain Docker daemon without Cauldron file operations)
// must not recurse into the newly created destination through another mount.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContainerFileError, copyFiles, type DirEntry, type FileStat, type PlaceFiles } from '../src/files.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Minimal in-memory filesystem shared by two container views (e.g. /work and /same). */
function sharedVolume(initial: { folders: string[]; files: Record<string, string> }, maxFolders = 20) {
  const folders = new Set(['/', ...initial.folders]);
  const files = new Map<string, Uint8Array>(
    Object.entries(initial.files).map(([path, content]) => [path, encode(content)]),
  );
  const map = (path: string) => path.replace(/^\/(work|same)(?=\/|$)/, '') || '/';
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
  const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

  const standIn: PlaceFiles = {
    async stat(_place, raw) {
      const path = map(raw);
      if (folders.has(path)) return { kind: 'directory', symlink: false, ctime: 0, mtime: 0, size: 0 } satisfies FileStat;
      const bytes = files.get(path);
      if (bytes !== undefined) return { kind: 'file', symlink: false, ctime: 0, mtime: 0, size: bytes.byteLength } satisfies FileStat;
      throw new ContainerFileError('FileNotFound', raw);
    },
    async readDirectory(_place, raw) {
      const dir = map(raw);
      if (!folders.has(dir)) throw new ContainerFileError('FileNotFound', raw);
      const entries: DirEntry[] = [];
      for (const folder of folders) {
        if (folder !== '/' && parentOf(folder) === dir) {
          entries.push({ name: nameOf(folder), kind: 'directory', symlink: false });
        }
      }
      for (const file of files.keys()) {
        if (parentOf(file) === dir) {
          entries.push({ name: nameOf(file), kind: 'file', symlink: false });
        }
      }
      return entries.sort((a, b) => a.name.localeCompare(b.name));
    },
    async readFile(_place, raw) {
      const bytes = files.get(map(raw));
      if (bytes === undefined) throw new ContainerFileError('FileNotFound', raw);
      return bytes;
    },
    async writeFile(_place, raw, content, { create, overwrite }) {
      const path = map(raw);
      const exists = files.has(path) || folders.has(path);
      if (exists && !overwrite) throw new ContainerFileError('FileExists', raw);
      if (!exists && !create) throw new ContainerFileError('FileNotFound', raw);
      if (!folders.has(parentOf(path))) throw new ContainerFileError('FileNotFound', raw);
      files.set(path, content);
    },
    async readStream() {
      throw new Error('unused');
    },
    async writeStream() {
      throw new Error('unused');
    },
    async createDirectory(_place, raw) {
      const path = map(raw);
      if (folders.has(path) || files.has(path)) throw new ContainerFileError('FileExists', raw);
      if (!folders.has(parentOf(path))) throw new ContainerFileError('FileNotFound', raw);
      if (folders.size >= maxFolders) throw new Error('stopped runaway recursion');
      folders.add(path);
    },
    async delete() {
      throw new Error('unused');
    },
    async rename() {
      throw new Error('unused');
    },
  };
  return { standIn, folders, files };
}

test('two views of one volume do not recurse when copying into a direct child', async () => {
  const { standIn, folders, files } = sharedVolume({ folders: [], files: { '/note.txt': 'hello' } }, 5);
  const first = { container: 'desk' }, second = { container: 'copy' };
  await copyFiles(async () => standIn, first, '/work', second, '/same/next', { overwrite: false, move: false });
  assert.deepEqual([...folders].sort(), ['/', '/next']);
  assert.equal(decode(files.get('/note.txt')!), 'hello');
  assert.equal(decode(files.get('/next/note.txt')!), 'hello');
  assert.equal(files.size, 2);
});

test('two views of one volume do not recurse when copying into a nested subfolder', async () => {
  const { standIn, folders, files } = sharedVolume({ folders: ['/sub'], files: { '/sub/a.txt': 'one' } }, 6);
  const first = { container: 'desk' }, second = { container: 'copy' };
  await copyFiles(async () => standIn, first, '/work', second, '/same/sub/next', { overwrite: false, move: false });
  assert.deepEqual([...folders].sort(), ['/', '/sub', '/sub/next', '/sub/next/sub']);
  assert.equal(decode(files.get('/sub/a.txt')!), 'one');
  assert.equal(decode(files.get('/sub/next/sub/a.txt')!), 'one');
  assert.equal(files.size, 2);
});

test('same-place self-copy refusal handles root and trailing slashes without blocking siblings', async () => {
  const { standIn, folders, files } = sharedVolume({ folders: ['/box'], files: { '/box/a.txt': 'ok' } });
  const desk = { container: 'desk' };
  await assert.rejects(copyFiles(async () => standIn, desk, '/', desk, '/copy'), /copied into itself/);
  await assert.rejects(copyFiles(async () => standIn, desk, '/work/box/', desk, '/work/box/in'), /copied into itself/);
  await copyFiles(async () => standIn, desk, '/work/box', desk, '/work/box-copy');
  assert.ok(folders.has('/box-copy'));
  assert.equal(decode(files.get('/box-copy/a.txt')!), 'ok');
});
