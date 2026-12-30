import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanPath, readTar } from '../src/tar.ts';

const folder = mkdtempSync(join(tmpdir(), 'cauldron-tar-'));
after(() => rmSync(folder, { recursive: true }));

/** `tar` of macOS. On Linux, it comes with libarchive-tools. */
const bsdtar = process.platform === 'linux' ? 'bsdtar' : 'tar';

const LONG = `${'long-folder-name/'.repeat(12)}${'x'.repeat(140)}`;

mkdirSync(join(folder, 'files', LONG, '..'), { recursive: true });
writeFileSync(join(folder, 'files/hello'), 'hello\n', { mode: 0o640 });
writeFileSync(join(folder, 'files/größe'), new Uint8Array(100_000).fill(7));
writeFileSync(join(folder, 'files', LONG), 'at a long path');
symlinkSync('../a/target', join(folder, 'files/symlink'));
linkSync(join(folder, 'files/hello'), join(folder, 'files/zz-hard-link'));
utimesSync(join(folder, 'files/hello'), 1_700_000_000, 1_700_000_000.5);

for (const format of ['ustar', 'pax', 'gnutar']) {
  test(`reads a tar file in the format ${format}`, () => {
    // This order, so that `hello` is the file and `zz-hard-link` the link to it.
    const names = ['hello', 'größe', 'symlink', 'zz-hard-link', ...(format === 'ustar' ? [] : ['long-folder-name'])];
    const archive = execFileSync(bsdtar, [
      '--format', format, '--uid', '1000', '--gid', '100', '-cf', '-', '-C', join(folder, 'files'), ...names,
    ], { maxBuffer: 1 << 24, env: { ...process.env, COPYFILE_DISABLE: '1', LC_ALL: 'en_US.UTF-8' } });
    const entries = new Map([...readTar(new Uint8Array(archive))].map((entry) => [entry.path.normalize('NFC'), entry]));
    const { modified, content, raw, ...hello } = entries.get('hello')!;
    assert.deepEqual(hello, {
      path: 'hello', kind: 'file', mode: 0o640, uid: 1000, gid: 100, target: '', major: 0, minor: 0,
    });
    assert.equal(Math.floor(modified / 1000), 1_700_000_000);
    assert.equal(new TextDecoder().decode(content), 'hello\n');
    assert.equal(Buffer.from(raw).includes('hello\n'), true);
    // Everything of all entries, one after the other, is the archive without its end.
    const parts = Buffer.concat([...entries.values()].map((entry) => entry.raw));
    assert.equal(parts.compare(archive, 0, parts.length), 0);
    assert.equal(archive.subarray(parts.length).every((byte) => byte === 0), true);
    assert.equal(entries.get('größe')!.content.length, 100_000);
    assert.equal(entries.get('symlink')!.kind, 'symlink');
    assert.equal(entries.get('symlink')!.target, '../a/target');
    const link = entries.get('zz-hard-link')!;
    assert.deepEqual([link.kind, cleanPath(link.target)], ['link', 'hello']);
    if (format === 'ustar') return;
    assert.equal(new TextDecoder().decode(entries.get(LONG)!.content), 'at a long path');
    assert.equal(entries.get('long-folder-name')!.kind, 'directory');
  });
}

test('an archive that ends too early is an error', () => {
  const archive = execFileSync('tar', ['-cf', '-', '-C', join(folder, 'files'), 'größe']);
  assert.throws(() => [...readTar(new Uint8Array(archive).subarray(0, 50_000))], /middle of a file/);
});

test('paths never lead out', () => {
  assert.equal(cleanPath('./a//b/'), 'a/b');
  assert.equal(cleanPath('../../etc/passwd'), 'etc/passwd');
  assert.equal(cleanPath('/a/../../b'), 'b');
});
