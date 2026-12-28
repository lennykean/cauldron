import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isPlainEnter, parseDiff, pruneStaleChangesDirs, removeSessionChangesDir, SessionChanges, type Exec } from '../src/changes.ts';

const run: Exec = (command, env, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).name === 'AbortError') {
        resolve({ exit: 143, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      } else {
        reject(error);
      }
    });
    child.on('close', (code) => resolve({ exit: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
  });

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run(['git', '-C', cwd, ...args]);
  assert.equal(res.exit, 0, `git ${args.join(' ')} failed: ${new TextDecoder().decode(res.stderr)}`);
  return new TextDecoder().decode(res.stdout).trim();
}

/** Hashes every path, mode, and file byte under a directory so we can prove `.git` is untouched byte-for-byte. */
function digestTree(dir: string): string {
  const hash = createHash('sha256');
  const walk = (rel: string) => {
    const full = rel ? join(dir, rel) : dir;
    const entries = readdirSync(full).sort();
    for (const name of entries) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childFull = join(dir, childRel);
      const st = statSync(childFull);
      hash.update(`${childRel}\0${st.isDirectory() ? 'd' : 'f'}\0${st.mode & 0o777}\0`);
      if (st.isDirectory()) {
        walk(childRel);
      } else {
        hash.update(readFileSync(childFull));
        hash.update('\0');
      }
    }
  };
  walk('');
  return hash.digest('hex');
}

test('isPlainEnter accepts plain submit keys and rejects multiline, modifiers, and pastes', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  assert.equal(isPlainEnter(enc('\r')), true);
  assert.equal(isPlainEnter(enc('\n')), true);
  assert.equal(isPlainEnter(enc('\x1b[13u')), true);
  assert.equal(isPlainEnter(enc('\x1b[13;1u')), true);
  assert.equal(isPlainEnter(enc('fix bug\r')), true);

  assert.equal(isPlainEnter(enc('\x1b\r')), false);
  assert.equal(isPlainEnter(enc('\x1b[13;2u')), false);
  assert.equal(isPlainEnter(enc('line1\\\r')), false);
  assert.equal(isPlainEnter(enc('\x1b[200~hello\r\x1b[201~')), false);
  assert.equal(isPlainEnter(enc('hello')), false);
  assert.equal(isPlainEnter(enc('\x03')), false);
});

test('snapshot and diff leave .git byte-for-byte identical and never execute repo hooks, fsmonitor, filters, or textconv', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-changes-'));
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  const marker = join(root, 'pwned');
  mkdirSync(repo, { recursive: true });
  try {
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    writeFileSync(join(repo, 'keep.txt'), 'stay\n');
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil diff=evil\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    // Configure every dangerous repo-level execution vector in `.git/config` and `.git/hooks`.
    await git(repo, 'config', 'filter.evil.clean', `touch "${marker}-filter-clean" && cat`);
    await git(repo, 'config', 'filter.evil.smudge', `touch "${marker}-filter-smudge" && cat`);
    await git(repo, 'config', 'diff.evil.textconv', `touch "${marker}-textconv" && cat`);
    await git(repo, 'config', 'diff.external', `sh -c 'touch "${marker}-extdiff"'`);
    await git(repo, 'config', 'core.fsmonitor', `sh -c 'touch "${marker}-fsmonitor"'`);
    const hookFile = join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hookFile, `#!/bin/sh\ntouch "${marker}-hook"\n`);
    chmodSync(hookFile, 0o755);

    const beforeGitDigest = digestTree(join(repo, '.git'));

    const tracker = new SessionChanges({ session: 'sess_1', folder: repo, tempRoot, exec: run, now: () => 1700000000000 });
    assert.equal(await tracker.snapshot(5000), true);
    assert.equal(await tracker.diff(false), undefined, 'no changes right after snapshot');

    // Simulate agent edits: modify a.txt (+2 -1), add new.txt (+3), delete keep.txt (-1), write ignored file.
    writeFileSync(join(repo, 'a.txt'), 'one\nTWO\nthree\nfour\n');
    writeFileSync(join(repo, 'new.txt'), 'x\ny\nz\n');
    rmSync(join(repo, 'keep.txt'));
    writeFileSync(join(repo, 'ignored.log'), 'should be ignored\n');

    const summary = await tracker.diff(false);
    assert.ok(summary);
    assert.equal(summary.files, 3);
    assert.equal(summary.added, 5);
    assert.equal(summary.removed, 2);
    assert.equal(summary.since, 1700000000000);
    assert.deepEqual(
      summary.list.map(({ path, status, added, removed }) => ({ path, status, added, removed })),
      [
        { path: 'a.txt', status: 'M', added: 2, removed: 1 },
        { path: 'keep.txt', status: 'D', added: 0, removed: 1 },
        { path: 'new.txt', status: 'A', added: 3, removed: 0 },
      ],
    );

    // Review reads pre-prompt contents from our temp object store / alternate without modifying `.git`.
    const modEntry = summary.list.find((f) => f.path === 'a.txt')!;
    const delEntry = summary.list.find((f) => f.path === 'keep.txt')!;
    const addEntry = summary.list.find((f) => f.path === 'new.txt')!;
    assert.equal(await tracker.readBefore(modEntry.oldOid), 'one\ntwo\nthree\n');
    assert.equal(await tracker.readBefore(delEntry.oldOid), 'stay\n');
    assert.equal(await tracker.readBefore(addEntry.oldOid), '');

    // Revert everything back to pre-prompt state -> line disappears.
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    writeFileSync(join(repo, 'keep.txt'), 'stay\n');
    rmSync(join(repo, 'new.txt'));
    assert.equal(await tracker.diff(false), undefined, 'reverted changes clear the line');

    await tracker.dispose();
    assert.equal(existsSync(tracker.tempDir), false, 'temp dir cleaned up on dispose');

    // Condition 1: `.git` is byte-for-byte identical before and after.
    assert.equal(digestTree(join(repo, '.git')), beforeGitDigest, '.git must be byte-for-byte identical');

    // Condition 3: nothing in the project executed.
    for (const suffix of ['filter-clean', 'filter-smudge', 'textconv', 'extdiff', 'fsmonitor', 'hook']) {
      assert.equal(existsSync(`${marker}-${suffix}`), false, `project ${suffix} must never run`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commit by agent keeps line until next prompt; later commit by person clears line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-commit-'));
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  mkdirSync(repo, { recursive: true });
  try {
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'app.js'), 'const a = 1;\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    const tracker = new SessionChanges({ session: 'sess_commit', folder: repo, tempRoot, exec: run });

    // Turn 1: agent edits AND commits while working -> line stays even if a watcher diff fires
    // before noteTurnFinished(), and stays after turn finishes until next prompt.
    assert.equal(await tracker.snapshot(), true);
    writeFileSync(join(repo, 'app.js'), 'const a = 1;\nconst b = 2;\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'agent commit');
    const beforeNote = await tracker.diff(false);
    assert.ok(beforeNote, 'watcher diff before noteTurnFinished must not clear agent commit');
    assert.equal(beforeNote.files, 1);
    await tracker.noteTurnFinished();
    const afterAgentCommit = await tracker.diff(false);
    assert.ok(afterAgentCommit, 'line stays after agent commits');
    assert.equal(afterAgentCommit.files, 1);
    assert.equal(afterAgentCommit.added, 1);

    // Turn 2: next prompt takes a new snapshot -> line clears, then agent edits without committing.
    assert.equal(await tracker.snapshot(), true);
    assert.equal(await tracker.diff(false), undefined);
    writeFileSync(join(repo, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    await tracker.noteTurnFinished();
    const afterAgentEdit = await tracker.diff(false);
    assert.ok(afterAgentEdit);
    assert.equal(afterAgentEdit.added, 1);

    // Person commits the agent's uncommitted changes while agent is idle -> line clears.
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'user commit');
    assert.equal(await tracker.diff(false), undefined, 'person committing clears the line');

    await tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-git project and slow snapshot timeout (200 ms) behave cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-nongit-'));
  const project = join(root, 'plain');
  const tempRoot = join(root, 'tmp');
  mkdirSync(project, { recursive: true });
  try {
    writeFileSync(join(project, 'hello.js'), 'console.log(1);\n');
    const tracker = new SessionChanges({ session: 'sess_plain', folder: project, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(5000), true);
    writeFileSync(join(project, 'hello.js'), 'console.log(2);\nconsole.log(3);\n');
    const summary = await tracker.diff(false);
    assert.ok(summary);
    assert.equal(summary.files, 1);
    assert.equal(summary.added, 2);
    assert.equal(summary.removed, 1);
    await tracker.dispose();

    // Slow snapshot exceeding timeout aborts the child process, returns false promptly, and discards late completion.
    let resolveSlow!: (value: { exit: number; stdout: Uint8Array; stderr: Uint8Array }) => void;
    let wasAborted = false;
    const slowExec: Exec = (_cmd, _env, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => { wasAborted = true; }, { once: true });
        resolveSlow = resolve;
      });
    const slow = new SessionChanges({ session: 'sess_slow', folder: project, tempRoot, exec: slowExec });
    const start = performance.now();
    const ok = await slow.snapshot(120);
    const elapsed = performance.now() - start;
    assert.equal(ok, false);
    assert.equal(wasAborted, true, 'timed-out snapshot must abort the child process');
    assert.ok(elapsed < 260, `timeout took ${elapsed.toFixed(0)} ms`);
    assert.equal(slow.hasSnapshot, false);
    resolveSlow({ exit: 0, stdout: new Uint8Array(), stderr: new Uint8Array() });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(slow.hasSnapshot, false, 'late snapshot result must stay discarded');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent diff() calls serialize cleanly and never corrupt the index (#92 point 1)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-conc-'));
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  mkdirSync(repo, { recursive: true });
  try {
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    for (let i = 0; i < 100; i++) writeFileSync(join(repo, `f${i}.txt`), `line ${i}\n`);
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    const tracker = new SessionChanges({ session: 'sess_conc', folder: repo, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(), true);
    for (let round = 0; round < 3; round++) {
      writeFileSync(join(repo, 'f1.txt'), `changed ${round}\n`);
      const results = await Promise.all(Array.from({ length: 12 }, () => tracker.diff(true)));
      for (const res of results) {
        assert.ok(res, 'every concurrent diff must succeed');
        assert.equal(res.files, 1);
        assert.equal(res.added, 1);
        assert.equal(res.removed, 1);
        assert.equal(res.list[0]?.path, 'f1.txt');
      }
    }
    await tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repeated diffs keep ephemeral objects out of /tmp and exclude oversized files (#92 point 2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-size-'));
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  mkdirSync(repo, { recursive: true });
  try {
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.js'), 'const x = 1;\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    // Large untracked file (> 2 MiB) and moderate file (200 KiB) edited repeatedly.
    const big = join(repo, 'shop.db');
    writeFileSync(big, Buffer.alloc(3 * 1024 * 1024, 0x41));
    const tracker = new SessionChanges({ session: 'sess_size', folder: repo, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(), true);

    for (let i = 0; i < 6; i++) {
      appendFileSync(big, Buffer.alloc(256, i));
      writeFileSync(join(repo, 'a.js'), `const x = ${i};\n` + 'x'.repeat(200 * 1024) + '\n');
      const summary = await tracker.diff(true);
      assert.ok(summary);
      assert.deepEqual(summary.list.map((f) => f.path), ['a.js'], 'oversized shop.db must stay excluded');
    }
    // No ephemeral look-* dirs remain and tempDir stayed far smaller than 6 * 3 MiB.
    const leftovers = readdirSync(tracker.tempDir).filter((name) => name.startsWith('look-'));
    assert.deepEqual(leftovers, []);
    const totalBytes = (dir: string): number =>
      readdirSync(dir, { withFileTypes: true }).reduce(
        (sum, entry) => sum + (entry.isDirectory() ? totalBytes(join(dir, entry.name)) : statSync(join(dir, entry.name)).size),
        0,
      );
    assert.ok(totalBytes(tracker.tempDir) < 1024 * 1024, `tempDir grew too large: ${totalBytes(tracker.tempDir)} bytes`);
    await tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('submodules never run their own hooks, fsmonitor, or filters (#92 point 3)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-sub-'));
  const inner = join(root, 'inner');
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  const marker = join(root, 'ran');
  mkdirSync(inner, { recursive: true });
  mkdirSync(repo, { recursive: true });
  try {
    await git(inner, 'init', '-q');
    await git(inner, 'config', 'user.email', 'test@example.com');
    await git(inner, 'config', 'user.name', 'Test');
    writeFileSync(join(inner, 'lib.txt'), 'lib\n');
    writeFileSync(join(inner, '.gitattributes'), '*.txt filter=evil\n');
    await git(inner, 'add', '-A');
    await git(inner, 'commit', '-q', '-m', 'init');

    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.js'), 'a\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');
    await git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'lib');
    await git(repo, 'commit', '-q', '-m', 'add sub');
    await git(join(repo, 'lib'), 'config', 'core.fsmonitor', `touch ${marker}-fsmonitor; true`);
    await git(join(repo, 'lib'), 'config', 'filter.evil.clean', `sh -c 'touch ${marker}-filter; cat'`);

    const tracker = new SessionChanges({ session: 'sess_sub', folder: repo, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(), true);
    writeFileSync(join(repo, 'lib', 'lib.txt'), 'changed\n');
    writeFileSync(join(repo, 'a.js'), 'b\n');
    const summary = await tracker.diff(false);
    assert.ok(summary);
    assert.deepEqual(summary.list.map((f) => f.path), ['a.js']);
    assert.equal(existsSync(`${marker}-fsmonitor`), false, 'submodule core.fsmonitor must never run');
    assert.equal(existsSync(`${marker}-filter`), false, 'submodule clean filter must never run');
    await tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('previously ignored files stay excluded when un-ignored, and parent-repo .gitignore applies (#92 point 4)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-ign-'));
  const repo = join(root, 'repo');
  const parent = join(root, 'parent');
  const tempRoot = join(root, 'tmp');
  mkdirSync(join(repo, 'data'), { recursive: true });
  mkdirSync(join(parent, 'web', 'node_modules', 'pkg'), { recursive: true });
  try {
    // 4a. Un-ignoring .env and data/ must not make them appear as new files.
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.js'), 'a\n');
    writeFileSync(join(repo, '.gitignore'), '.env\ndata\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');
    writeFileSync(join(repo, '.env'), 'SECRET=1\n');
    writeFileSync(join(repo, 'data', 'shop.sql'), 'row\n'.repeat(100));

    const t1 = new SessionChanges({ session: 'sess_ign1', folder: repo, tempRoot, exec: run });
    assert.equal(await t1.snapshot(), true);
    writeFileSync(join(repo, '.gitignore'), '# nothing\n');
    const s1 = await t1.diff(false);
    assert.ok(s1);
    assert.deepEqual(s1.list.map((f) => f.path), ['.gitignore']);
    assert.equal(s1.added, 1);
    assert.equal(s1.removed, 2);
    await t1.dispose();

    // 4b. Subfolder inside a parent repository inherits the parent's .gitignore.
    await git(parent, 'init', '-q');
    await git(parent, 'config', 'user.email', 'test@example.com');
    await git(parent, 'config', 'user.name', 'Test');
    writeFileSync(join(parent, '.gitignore'), 'node_modules\n');
    writeFileSync(join(parent, 'web', 'app.js'), 'app\n');
    await git(parent, 'add', '-A');
    await git(parent, 'commit', '-q', '-m', 'init');
    writeFileSync(join(parent, 'web', 'node_modules', 'pkg', 'index.js'), 'x\n');

    const t2 = new SessionChanges({ session: 'sess_ign2', folder: join(parent, 'web'), tempRoot, exec: run });
    assert.equal(await t2.snapshot(), true);
    writeFileSync(join(parent, 'web', 'node_modules', 'pkg', 'index.js'), 'y\n');
    assert.equal(await t2.diff(false), undefined, 'parent-ignored node_modules must not count');
    writeFileSync(join(parent, 'web', 'app.js'), 'app2\n');
    const s2 = await t2.diff(false);
    assert.ok(s2);
    assert.deepEqual(s2.list.map((f) => f.path), ['app.js']);
    await t2.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('nested uncommitted git repo, unreadable file, and missing before-blob behave cleanly (#92 point 5)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-edge-'));
  const repo = join(root, 'repo');
  const tempRoot = join(root, 'tmp');
  mkdirSync(repo, { recursive: true });
  try {
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.js'), 'one\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    // Nested repo with no commit + unreadable file before snapshot.
    mkdirSync(join(repo, 'nested1'));
    await git(join(repo, 'nested1'), 'init', '-q');
    writeFileSync(join(repo, 'nested1', 'x.txt'), 'x\n');
    const secret = join(repo, 'secret');
    writeFileSync(secret, 's\n');
    chmodSync(secret, 0o000);

    const tracker = new SessionChanges({ session: 'sess_edge', folder: repo, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(), true);

    // Agent edits a.js and creates another nested repo with no commit mid-turn.
    writeFileSync(join(repo, 'a.js'), 'two\n');
    mkdirSync(join(repo, 'nested2'));
    await git(join(repo, 'nested2'), 'init', '-q');
    writeFileSync(join(repo, 'nested2', 'y.txt'), 'y\n');
    const summary = await tracker.diff(false);
    assert.ok(summary);
    assert.deepEqual(summary.list.map((f) => f.path), ['a.js']);

    // readBefore throws when the requested blob object is gone instead of returning ''.
    await assert.rejects(() => tracker.readBefore('f'.repeat(40)), /Could not read the previous version/);
    await tracker.dispose();
    chmodSync(secret, 0o644);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stale temp dirs are pruned and large non-git projects bail out with zero /tmp files (#92 points 6 & 7)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-nongit-'));
  const plain = join(root, 'plain');
  const tempRoot = join(root, 'tmp');
  mkdirSync(join(plain, 'node_modules'), { recursive: true });
  try {
    // Point 7: non-git project above maxNonGitFiles bails out without creating tempDir.
    for (let i = 0; i < 60; i++) writeFileSync(join(plain, 'node_modules', `f${i}.js`), `export default ${i};\n`);
    const tracker = new SessionChanges({ session: 'sess_big_plain', folder: plain, tempRoot, maxNonGitFiles: 50, exec: run });
    assert.equal(await tracker.snapshot(500), false);
    assert.equal(existsSync(tracker.tempDir), false, 'bailed-out non-git project must write 0 files to /tmp');

    // Point 6: pruneStaleChangesDirs and removeSessionChangesDir clean up orphaned session folders.
    mkdirSync(join(tempRoot, 'live_one'), { recursive: true });
    mkdirSync(join(tempRoot, 'stale_one'), { recursive: true });
    mkdirSync(join(tempRoot, 'stale_two'), { recursive: true });
    await pruneStaleChangesDirs(run, ['live_one'], { tempRoot });
    assert.equal(existsSync(join(tempRoot, 'live_one')), true);
    assert.equal(existsSync(join(tempRoot, 'stale_one')), false);
    assert.equal(existsSync(join(tempRoot, 'stale_two')), false);
    await removeSessionChangesDir(run, 'live_one', { tempRoot });
    assert.equal(existsSync(join(tempRoot, 'live_one')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('names with quotes, tabs, backslashes, or newlines stay excluded when ignored or submodules (#366)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-odd-names-'));
  const repo = join(root, 'repo');
  const subSrc = join(root, 'sub-src');
  const tempRoot = join(root, 'tmp');
  const marker = join(root, 'ran');
  mkdirSync(repo, { recursive: true });
  mkdirSync(subSrc, { recursive: true });
  try {
    // 1. Ignored files with quote, tab, backslash, and newline stay excluded after un-ignoring.
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, '.gitignore'), 'secret*\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');
    for (const odd of ['secret"a', 'secret\tb', 'secret\\c', 'secret\nd']) {
      writeFileSync(join(repo, odd), 'k\n');
    }

    // 2. Submodule with a quote in its name never executes its own fsmonitor or clean filter.
    await git(subSrc, 'init', '-q');
    await git(subSrc, 'config', 'user.email', 'test@example.com');
    await git(subSrc, 'config', 'user.name', 'Test');
    writeFileSync(join(subSrc, 'lib.txt'), 'lib\n');
    writeFileSync(join(subSrc, '.gitattributes'), '*.txt filter=evil\n');
    await git(subSrc, 'add', '-A');
    await git(subSrc, 'commit', '-q', '-m', 'sub init');

    await git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'li"b');
    await git(repo, 'commit', '-q', '-m', 'add odd submodule');
    await git(join(repo, 'li"b'), 'config', 'core.fsmonitor', `touch ${marker}-fsmonitor; true`);
    await git(join(repo, 'li"b'), 'config', 'filter.evil.clean', `sh -c 'touch ${marker}-filter; cat'`);

    const tracker = new SessionChanges({ session: 'sess_odd', folder: repo, tempRoot, exec: run });
    assert.equal(await tracker.snapshot(), true);

    writeFileSync(join(repo, '.gitignore'), '#\n');
    writeFileSync(join(repo, 'li"b/lib.txt'), 'changed\n');

    const summary = await tracker.diff(false);
    assert.ok(summary);
    assert.deepEqual(
      summary.list.map((f) => f.path),
      ['.gitignore'],
      'un-ignored odd-named files and odd-named submodule must not count',
    );
    assert.equal(existsSync(`${marker}-fsmonitor`), false, 'odd-named submodule fsmonitor must never run');
    assert.equal(existsSync(`${marker}-filter`), false, 'odd-named submodule clean filter must never run');

    await tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseDiff handles spaces, binary files, and deletions', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const numstat = enc('10\t2\tdir/with space.ts\x00-\t-\tlogo.png\x000\t5\told.js\x00');
  const raw = enc(
    `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0dir/with space.ts\0` +
    `:000000 100644 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0logo.png\0` +
    `:100644 000000 ${'d'.repeat(40)} ${'0'.repeat(40)} D\0old.js\0`,
  );
  const files = parseDiff(numstat, raw);
  assert.deepEqual(files, [
    { path: 'dir/with space.ts', status: 'M', oldOid: 'a'.repeat(40), added: 10, removed: 2, isBinary: false },
    { path: 'logo.png', status: 'A', oldOid: '0'.repeat(40), added: 0, removed: 0, isBinary: true },
    { path: 'old.js', status: 'D', oldOid: 'd'.repeat(40), added: 0, removed: 5, isBinary: false },
  ]);
});

test('performance measurement with 5,000 (and optional 50,000 via SCALE_50K=1) files', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-scale-'));
  const tempRoot = join(root, 'tmp');
  const sizes = process.env.SCALE_50K === '1' ? [5_000, 50_000] : [5_000];
  try {
    for (const count of sizes) {
      const repo = join(root, `repo-${count}`);
      mkdirSync(repo, { recursive: true });
      await git(repo, 'init', '-q');
      await git(repo, 'config', 'user.email', 'test@example.com');
      await git(repo, 'config', 'user.name', 'Test');
      for (let d = 0; d < Math.ceil(count / 250); d++) {
        const sub = join(repo, `d${d}`);
        mkdirSync(sub, { recursive: true });
        for (let i = 0; i < 250 && d * 250 + i < count; i++) {
          writeFileSync(join(sub, `f${i}.txt`), `line ${d}-${i}\n`);
        }
      }
      await git(repo, 'add', '-A');
      await git(repo, 'commit', '-q', '-m', 'seed');

      const tracker = new SessionChanges({ session: `scale_${count}`, folder: repo, tempRoot, exec: run });
      const t0 = performance.now();
      assert.equal(await tracker.snapshot(), true);
      const firstSnapMs = performance.now() - t0;

      // Second prompt snapshot with warm index.
      const t1 = performance.now();
      assert.equal(await tracker.snapshot(), true);
      const warmSnapMs = performance.now() - t1;

      // Modify 3 files and measure diff.
      writeFileSync(join(repo, 'd0', 'f0.txt'), 'changed 0\nextra\n');
      writeFileSync(join(repo, 'd0', 'f1.txt'), 'changed 1\n');
      writeFileSync(join(repo, 'd0', 'added.txt'), 'new file\n');
      const t2 = performance.now();
      const summary = await tracker.diff(false);
      const diffMs = performance.now() - t2;

      assert.ok(summary);
      assert.equal(summary.files, 3);
      assert.equal(summary.added, 4);
      assert.equal(summary.removed, 2);
      t.diagnostic(`${count} files: first snapshot ${firstSnapMs.toFixed(1)} ms, warm snapshot ${warmSnapMs.toFixed(1)} ms, diff ${diffMs.toFixed(1)} ms`);
      await tracker.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
