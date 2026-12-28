import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readGitIndex } from './git-index.ts';

test('reads what Git writes, in all versions', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-index-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, env, stdio: 'pipe' }).toString();
  git('init', '--quiet');
  assert.equal(readGitIndex(new Uint8Array()), undefined);

  const long = 'a'.repeat(200);
  const paths = ['a', 'run.sh', 'ü/ö.txt', 'src/main.ts', 'src/main.test.ts', `${long}/${long}/${'b'.repeat(120)}`, ...Array.from({ length: 300 }, (_, i) => `many/${i}/${'x'.repeat(1 + (i % 13))}`)];
  for (const path of paths) {
    mkdirSync(join(folder, path, '..'), { recursive: true });
    writeFileSync(join(folder, path), path);
  }
  chmodSync(join(folder, 'run.sh'), 0o755);
  symlinkSync('a', join(folder, 'link'));
  git('add', '.');
  const expected = new Map(
    git('ls-files', '--stage', '-z')
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [info = '', path = ''] = line.split('\t');
        return [path, parseInt(info, 8)] as const;
      }),
  );
  assert.equal(expected.size, paths.length + 1);
  assert.deepEqual([expected.get('run.sh'), expected.get('link'), expected.get('a')], [0o100755, 0o120000, 0o100644]);

  for (const version of ['2', '4', '3']) {
    // Only an entry with something that version 2 cannot say needs version 3. This one is not in the folder then.
    if (version === '3') git('update-index', '--skip-worktree', 'src/main.ts');
    if (version === '3') expected.delete('src/main.ts');
    git('update-index', '--index-version', version);
    const data = readFileSync(join(folder, '.git/index'));
    assert.equal(data[7], Number(version));
    assert.deepEqual(readGitIndex(data), expected, `version ${version}`);
    assert.equal(readGitIndex(data.subarray(0, 700)), undefined);
  }
});
