import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { readVolume } from '../cli/folders.ts';

const folder = mkdtempSync(join(tmpdir(), 'cauldron-folders-'));
after(() => rmSync(folder, { recursive: true }));

mkdirSync(join(folder, 'inner'), { mode: 0o750 });
writeFileSync(join(folder, 'inner/program'), '#!/bin/sh\n', { mode: 0o755 });
utimesSync(join(folder, 'inner/program'), 1_700_000_000, 1_700_000_000);
symlinkSync('inner/program', join(folder, 'link'));

test('copies a folder with everything in it', async () => {
  const files = new Map(await readVolume(`${folder}:/t:ro`));
  assert.deepEqual([...files.keys()].sort(), ['/t', '/t/inner', '/t/inner/program', '/t/link']);
  const program = files.get('/t/inner/program')!;
  assert.equal(new TextDecoder().decode(program.content), '#!/bin/sh\n');
  assert.deepEqual([program.mode, program.modified], [0o755, 1_700_000_000_000]);
  assert.equal(files.get('/t/link')!.target, 'inner/program');
  const inner = files.get('/t/inner')!;
  assert.deepEqual([inner.mode, inner.content, inner.target], [0o750, undefined, undefined]);
});

test('copies a single file, and wants an absolute path', async () => {
  const [[path, file]] = await readVolume(`${join(folder, 'inner/program')}:/bin/program`);
  assert.deepEqual([path, file.content?.length], ['/bin/program', 10]);
  await assert.rejects(readVolume(`${folder}:t`), /begins with a slash/);
});
