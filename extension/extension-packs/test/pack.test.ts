import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { inMemory, openInPage, Pack, TooLarge, unpack } from '../src/index.ts';

interface File {
  name: string;
  text: string;
  mode?: number;
  isStored?: boolean;
  /** Bytes in the header in front of the file that the list knows nothing about. */
  extra?: number;
  /** What the list says of its size, if that is not true. */
  said?: number;
}

/** A ZIP file with these files. */
function archive(files: File[], comment = ''): Uint8Array {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const { name, text, mode = 0, isStored = false, extra = 0, said = Buffer.byteLength(text) } of files) {
    const [path, data] = [Buffer.from(name), isStored ? Buffer.from(text) : deflateRawSync(text)];
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(path.length, 26);
    header.writeUInt16LE(extra, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(isStored ? 0 : 8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(said, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE((mode << 16) >>> 0, 38);
    entry.writeUInt32LE(at, 42);
    list.push(entry, path);
    parts.push(header, path, Buffer.alloc(extra), data);
    at += 30 + path.length + extra + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(list.reduce((sum, { length }) => sum + length, 0), 12);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(comment.length, 20);
  return new Uint8Array(Buffer.concat([...parts, ...list, end, Buffer.from(comment)]));
}
const open = (files: File[], comment?: string) => new Pack(inMemory(archive(files, comment)), (data) => inflateRawSync(data));
const textOf = (data?: Uint8Array) => data && new TextDecoder().decode(data);

const FILES: File[] = [
  { name: 'extension.vsixmanifest', text: '<xml/>' },
  { name: 'extension/package.json', text: '{}' },
  { name: 'extension/bin/', text: '', isStored: true },
  { name: 'extension/bin/tool', text: 'x'.repeat(10_000), mode: 0o100755 },
  { name: 'extension/dist/deep/ä.js', text: 'long header', extra: 5000 },
  { name: 'extension/dist/empty', text: '' },
  { name: 'extension/dist/stored', text: 'as it is', isStored: true },
];

test('reads files and folders, whatever their headers look like', () => {
  for (const comment of ['', 'c'.repeat(3000)]) {
    const pack = open(FILES, comment);
    assert.deepEqual([...pack.files.keys()], ['package.json', 'bin/tool', 'dist/deep/ä.js', 'dist/empty', 'dist/stored']);
    assert.deepEqual([...pack.list('')!], ['package.json', 'bin', 'dist']);
    assert.deepEqual([...pack.list('dist')!], ['deep', 'empty', 'stored']);
    assert.equal(pack.list('nothing'), undefined);
    assert.equal(pack.read('nothing'), undefined);
    for (const { name, text } of FILES.slice(3)) assert.equal(textOf(pack.read(name.slice('extension/'.length))), text);
    assert.equal(pack.files.get('bin/tool')!.mode, 0o755);
    assert.equal(pack.files.get('package.json')!.mode, 0o644);
  }
});

test('refuses names that lead out of the folder, and damaged archives', () => {
  for (const name of ['extension/../evil', 'extension/a/../../evil', 'extension//etc/passwd', 'extension/./a']) assert.throws(() => open([{ name, text: 'x' }]), /wrong name/);
  const whole = archive(FILES);
  assert.throws(() => new Pack(inMemory(whole.subarray(0, whole.length - 30)), (data) => inflateRawSync(data)), /no archive/);
  const wrong = whole.slice();
  new DataView(wrong.buffer).setUint16(wrong.length - 12, 500, true);
  assert.throws(() => new Pack(inMemory(wrong), (data) => inflateRawSync(data)), /ends too early/);
});

test('unpacks everything or nothing', async () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  const folder = `${home}/extensions/a.b-1.0.0`;
  let opened = 0;
  const pack = async () => (opened++, open(FILES));
  let left = 3;
  const failing = { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => { if (!left--) throw new Error('ENOSPC'); fs.writeFileSync(...args); } };
  await assert.rejects(unpack(pack, folder, failing, 'one'), /ENOSPC/);
  assert.equal(fs.existsSync(folder), false);
  const seen: string[] = [];
  assert.equal(await unpack(pack, folder, fs, 'two', (path, data) => seen.push(`${path} ${data.length}`)), true);
  assert.ok(seen.includes('package.json 2'), seen.join());
  assert.equal(fs.readFileSync(`${folder}/dist/deep/ä.js`, 'utf8'), 'long header');
  assert.ok(fs.statSync(`${folder}/bin/tool`).mode & 0o100);
  assert.ok(!(fs.statSync(`${folder}/package.json`).mode & 0o111));
  // What an extension has changed there stays, and nobody downloads anything again.
  fs.writeFileSync(`${folder}/package.json`, 'changed');
  assert.equal(await unpack(pack, folder, fs, 'three'), false);
  assert.equal(fs.readFileSync(`${folder}/package.json`, 'utf8'), 'changed');
  assert.equal(opened, 2);
});

test('two windows at once end with one folder', async () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  const folder = `${home}/a.b-1.0.0`;
  const pack = async () => open(FILES);
  const both = await Promise.all(['one', 'two'].map((unique) => unpack(pack, folder, fs, unique)));
  assert.ok(both.includes(true));
  assert.equal(fs.readFileSync(`${folder}/package.json`, 'utf8'), '{}');
});

const inPage = (files: File[], comment?: string) => openInPage(new Blob([archive(files, comment) as Uint8Array<ArrayBuffer>]));

test('reads the same in a page, where a blob takes its time', async () => {
  for (const comment of ['', 'c'.repeat(3000)]) {
    const pack = await inPage(FILES, comment);
    assert.deepEqual([...pack.files.keys()], ['package.json', 'bin/tool', 'dist/deep/ä.js', 'dist/empty', 'dist/stored']);
    assert.deepEqual([...pack.list('dist')!], ['deep', 'empty', 'stored']);
    for (const { name, text } of FILES.slice(3)) assert.equal(textOf(await pack.read(name.slice('extension/'.length))), text);
    assert.equal(await pack.read('nothing'), undefined);
    assert.equal(await pack.platform(), undefined);
  }
  const about = '<PackageManifest><Metadata><Identity Language="en-US" Id="a" Version="1.0.0" Publisher="b" TargetPlatform="win32-x64" /></Metadata></PackageManifest>';
  assert.equal(await (await inPage([{ name: 'extension.vsixmanifest', text: about }])).platform(), 'win32-x64');
});

test('refuses what is too large before it unpacks anything', async () => {
  const many = Array.from({ length: 50_001 }, (_, index) => ({ name: `extension/${index}`, text: '', isStored: true }));
  assert.throws(() => open(many), TooLarge);
  await assert.rejects(inPage(many), TooLarge);
  // 3 GB, as the list says.
  assert.throws(() => open([{ name: 'extension/a', text: 'x', said: 1.5e9 }, { name: 'extension/b', text: 'x', said: 1.5e9 }]), TooLarge);
});

test('stops at a file that unpacks to more than the list says', async () => {
  const bomb = { name: 'extension/package.json', text: '0'.repeat(50_000_000), said: 10 };
  await assert.rejects((await inPage([bomb])).read('package.json'), /longer than its list says/);
  const pack = new Pack(inMemory(archive([bomb])), (data, size) => inflateRawSync(data, { maxOutputLength: size + 1 }));
  assert.throws(() => pack.read('package.json'));
});

test('makes an ordinary file of a link', async () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  await unpack(async () => open([{ name: 'extension/link', text: '/etc/passwd', mode: 0o120777, isStored: true }]), `${home}/a`, fs, 'one');
  assert.ok(fs.lstatSync(`${home}/a/link`).isFile());
  assert.equal(fs.readFileSync(`${home}/a/link`, 'utf8'), '/etc/passwd');
});

test('refuses a file that is also a folder', () => {
  assert.throws(() => open([{ name: 'extension/a', text: 'x' }, { name: 'extension/a/b', text: 'x' }]), /a file and a folder/);
});

test('unpacking shares reads between neighbours, reading one file leaves the others alone', async (t) => {
  const small = Array.from({ length: 1000 }, (_, i) => ({
    name: `extension/${i}.js`, text: `exports.number = ${i};${' '.repeat(200)}`, isStored: i % 2 === 0, extra: i === 120 ? 5000 : 0,
  }));
  const large = { name: 'extension/image', text: 'x'.repeat(2 ** 20), isStored: true };
  const other = { name: 'documentation/preview', text: 'y'.repeat(48 * 1024), isStored: true };
  const source = inMemory(archive([...small.slice(0, 600), other, ...small.slice(600), large]));
  const requests: number[] = [];
  const pack = new Pack({
    size: source.size,
    read(at, length) {
      requests.push(length);
      return source.read(at, length);
    },
  }, (data) => inflateRawSync(data));
  assert.equal(textOf(pack.read('0.js')), small[0]!.text);
  assert.ok(requests.at(-1)! < 512, 'reading one small file should not fetch a block');

  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let count = 0;
  await unpack(async () => pack, join(home, 'files'), fs, 'one', (path, data) => {
    const file = small[count++] ?? large;
    assert.equal(file.name, `extension/${path}`);
    assert.equal(textOf(data), file.text);
  });
  assert.equal(count, small.length + 1);
  assert.ok(requests.length < 10, `${requests.length} reads for the whole archive`);
  // The first read finds the list. The last one fetches the large file.
  const rest = requests.slice(1, -1);
  assert.ok(Math.max(...rest) <= 128 * 1024, 'no read of the whole archive');
  const total = rest.reduce((sum, length) => sum + length, 0);
  assert.ok(total < source.size - large.text.length - other.text.length + 1024, `${total} bytes for the small files`);
  assert.equal(textOf(pack.read('image')), large.text);
  assert.equal(textOf(pack.read('0.js')), small[0]!.text);
  assert.equal(textOf(pack.read('999.js')), small[999]!.text);
});

test('a stored file can be kept or transferred while its neighbours are still unpacking', async (t) => {
  const names = ['first', 'second', 'last'];
  const data = archive(names.map(name => ({ name: 'extension/' + name, text: name, isStored: true })));
  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const source of [data, Buffer.from(data)]) {
    const pack = new Pack(inMemory(source), () => assert.fail('stored files need no inflater'));
    const seen: Uint8Array[] = [];
    await unpack(async () => pack, join(home, source.constructor.name), fs, 'one', (path, bytes) => {
      if (path === 'second') {
        assert.ok(bytes.buffer instanceof ArrayBuffer);
        seen.push(structuredClone(bytes, { transfer: [bytes.buffer] }));
        assert.equal(bytes.byteLength, 0);
      } else {
        seen.push(bytes);
      }
    });
    assert.deepEqual(seen.map(textOf), names);
    assert.equal(textOf(pack.read('second')), 'second');
  }
});

test('many files go in one call, and one by one if that does not work', async (t) => {
  const small = Array.from({ length: 300 }, (_, i) => ({ name: `extension/${i % 7}/${i}.js`, text: `${i}`, mode: 0o755 }));
  const large = { name: 'extension/large', text: 'x'.repeat(3 * 2 ** 20) };
  const home = fs.mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const works of [true, false]) {
    const calls: number[] = [];
    const folder = join(home, String(works));
    await unpack(async () => new Pack(inMemory(archive([...small, large, { name: 'extension/last', text: '' }])), (data) => inflateRawSync(data)), folder, fs, 'one', undefined, (files) => {
      calls.push(files.length);
      if (!works) return false;
      for (const { path, data, mode } of files) {
        fs.mkdirSync(join(path, '..'), { recursive: true });
        fs.writeFileSync(path, data, { mode });
      }
      return true;
    });
    assert.deepEqual(calls, [300, 1, 1]);
    for (const { name, text } of [...small, large]) assert.equal(fs.readFileSync(join(folder, name.slice(10)), 'utf8'), text);
    assert.equal(fs.statSync(join(folder, '3/3.js')).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(join(folder, 'last'), 'utf8'), '');
  }
});
