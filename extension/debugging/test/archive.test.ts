import { deepEqual, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { TIME } from '../../../cli/tools/archive.ts';
import { writePythonArchive } from '../../../debugger/build.ts';
import { readTar } from '../../../desktop/src/simulation/tar.ts';

test('python.tgz keeps the debugger and its notices without build machine metadata', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'debugger-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const files = new Map([
    ['attach.py', 'attach'],
    ['debugpy/LICENSE', 'license'],
    ['debugpy/ThirdPartyNotices.txt', 'notices'],
    ['debugpy/__init__.py', ''],
    [`debugpy/${'long'.repeat(23)}.py`, 'module'],
    ['sitecustomize.py', 'start'],
  ]);

  function pack(name: string, time: number, reverse: boolean): Buffer {
    const folder = join(temp, name);
    mkdirSync(join(folder, 'debugpy/empty'), { recursive: true });
    for (const [path, text] of reverse ? [...files].reverse() : files) {
      writeFileSync(join(folder, path), text, { mode: reverse ? 0o600 : 0o755 });
      utimesSync(join(folder, path), time, time);
    }
    const file = join(temp, name + '.tgz');
    writePythonArchive(folder, file);
    return readFileSync(file);
  }

  const archive = pack('first', 1_700_000_000, false);
  const tar = gunzipSync(archive);
  const entries = [...readTar(tar)];
  ok(entries.every(({ uid, gid }) => uid === 0 && gid === 0), 'numeric ownership');
  ok(entries.every(({ modified }) => modified === TIME * 1000), 'fixed timestamp');
  deepEqual(entries.map(({ path }) => path), ['', 'debugpy', 'debugpy/empty', ...files.keys()].sort());
  // The reader returns numeric IDs only. Check both padded names in each ustar header too.
  const owner = Buffer.alloc(32);
  owner.write('root');
  let offset = 0;
  for (const { path, type, mode, data } of entries) {
    const header = tar.subarray(offset, offset + 512);
    ok(owner.equals(header.subarray(265, 297)) && owner.equals(header.subarray(297, 329)), 'owner and group names');
    offset += 512 * (1 + Math.ceil((data?.length ?? 0) / 512));
    const text = files.get(path);
    deepEqual([type, mode, data && Buffer.from(data).toString()], text === undefined ? ['directory', 0o755, undefined] : ['file', 0o644, text]);
  }
  ok(archive.equals(pack('second', 1_800_000_000, true)), 'same bytes for different file order, permissions and times');
});
