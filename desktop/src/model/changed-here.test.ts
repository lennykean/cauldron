import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ASK_GIT_SPACE, wordsForChanged } from './changed-here.ts';
import { wordsFor } from './unsaved.ts';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' });
}

function askSpace(dir: string): string {
  return execFileSync('sh', ['-c', `cd "$1" && git() { command git -c safe.directory='*' "$@"; } && { ${ASK_GIT_SPACE}; }`, 'sh', dir], { encoding: 'utf8' });
}

function spaceCounts(dir: string): { files: number; branch: string; commits: number; remotes: number; stashes: number } {
  const [files = '', branch = '', commits = '', remotes = '', stashes = ''] = askSpace(dir).trim().split('\n').map((line) => line.trim());
  return { files: Number(files), branch, commits: Number(commits), remotes: Number(remotes), stashes: Number(stashes) };
}

/** Clones an origin that has a pushed tag on main AND a release tag whose commit is on no branch there. */
function cloneWithServerTags(t: test.TestContext): { root: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-git-changed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  const work = join(root, 'work');
  git(root, 'init', '-q', '-b', 'main', origin);
  git(origin, 'config', 'user.email', 'a@example.com');
  git(origin, 'config', 'user.name', 'Test');
  writeFileSync(join(origin, 'a.txt'), 'hello\n');
  git(origin, 'add', 'a.txt');
  git(origin, 'commit', '-q', '-m', 'init');
  git(origin, 'tag', '-a', 'v1', '-m', 'release 1');
  // Release tag on the server whose commit is on no remote branch.
  git(origin, 'checkout', '-q', '-b', 'release-0.9');
  writeFileSync(join(origin, 'release.txt'), '0.9\n');
  git(origin, 'add', 'release.txt');
  git(origin, 'commit', '-q', '-m', 'release 0.9');
  git(origin, 'tag', '-a', 'v0.9', '-m', 'release 0.9');
  git(origin, 'checkout', '-q', 'main');
  git(origin, 'branch', '-q', '-D', 'release-0.9');
  git(root, 'clone', '-q', origin, work);
  git(work, 'config', 'user.email', 'a@example.com');
  git(work, 'config', 'user.name', 'Test');
  return { root, work };
}

test('says few files by their names, and many by their number', () => {
  const words = (paths: string[], hasMore = false) => wordsForChanged({ paths, hasMore });
  assert.equal(words(['a']), 'a');
  assert.equal(words(['a', 'b', 'c']), 'a, b and c');
  assert.equal(words(['a', 'b', 'c', 'd']), '4 files');
  assert.equal(words(['a', 'b', 'c', 'd'], true), 'more than 4 files');
});

test('ASK_GIT_SPACE counts stashes, local tag commits, detached HEAD and linked worktrees without false warnings on server tags or reflog-only commits', (t) => {
  const { root, work } = cloneWithServerTags(t);
  assert.equal(wordsFor(askSpace(work)), 'all pushed');

  writeFileSync(join(work, 'a.txt'), 'stashed 1\n');
  git(work, 'stash', 'push', '-q', '-m', 'first');
  assert.equal(wordsFor(askSpace(work)), '1 stash');

  writeFileSync(join(work, 'extra.txt'), 'stashed 2\n');
  git(work, 'stash', 'push', '-q', '-u', '-m', 'second\nline');
  assert.equal(wordsFor(askSpace(work)), '2 stashes');

  rmSync(join(work, '.git', 'logs', 'refs', 'stash'));
  assert.equal(wordsFor(askSpace(work)), '1 stash');
  git(work, 'update-ref', '-d', 'refs/stash');
  assert.equal(wordsFor(askSpace(work)), 'all pushed');

  git(work, 'checkout', '-q', '--detach', 'HEAD');
  writeFileSync(join(work, 'detached.txt'), 'only on HEAD\n');
  git(work, 'add', 'detached.txt');
  git(work, 'commit', '-q', '-m', 'detached work');
  assert.equal(wordsFor(askSpace(work)), '1 unpushed commit');

  git(work, 'tag', '-a', 'local-annotated', '-m', 'keep');
  git(work, 'checkout', '-q', 'main');
  assert.equal(wordsFor(askSpace(work)), '1 unpushed commit');
  git(work, 'tag', '-d', 'local-annotated');

  git(work, 'checkout', '-q', '-b', 'discarded');
  writeFileSync(join(work, 'temp.txt'), 'v1\n');
  git(work, 'add', 'temp.txt');
  git(work, 'commit', '-q', '-m', 'v1');
  git(work, 'checkout', '-q', 'main');
  git(work, 'branch', '-q', '-D', 'discarded');
  assert.equal(wordsFor(askSpace(work)), 'all pushed');

  const linked = join(root, 'linked-wt');
  git(work, 'worktree', 'add', '-q', '--detach', linked);
  writeFileSync(join(linked, 'wt.txt'), 'worktree work\n');
  git(linked, 'add', 'wt.txt');
  git(linked, 'commit', '-q', '-m', 'worktree detached commit');
  assert.equal(wordsFor(askSpace(work)), '1 unpushed commit');
  git(work, 'worktree', 'remove', '--force', linked);
  assert.equal(wordsFor(askSpace(work)), 'all pushed');

  const unborn = mkdtempSync(join(tmpdir(), 'cauldron-git-unborn-'));
  t.after(() => rmSync(unborn, { recursive: true, force: true }));
  git(unborn, 'init', '-q');
  assert.equal(spaceCounts(unborn).commits, 0);
});

test('ASK_GIT_SPACE sees submodules, linked worktrees, quotation marks, release tags, removed worktrees, and fails closed on broken indices', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cauldron-git-326-space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const make = (dir: string) => {
    git(root, 'init', '-q', '-b', 'main', dir);
    git(dir, 'config', 'user.email', 'a@example.com');
    git(dir, 'config', 'user.name', 'Test');
    writeFileSync(join(dir, 'one'), 'one\n');
    git(dir, 'add', 'one');
    git(dir, 'commit', '-q', '-m', 'one');
  };

  const lib = join(root, 'lib');
  make(lib);

  // Submodule with quotation mark in name: changed file, stash, and broken index.
  const oQuote = join(root, 'o-quote');
  make(oQuote);
  git(oQuote, 'submodule', 'add', '-q', lib, 'we"ird');
  git(oQuote, 'commit', '-q', '-m', 'add weird');
  const wQuote = join(root, 'w-quote');
  git(root, 'clone', '-q', '--recurse-submodules', oQuote, wQuote);
  git(join(wQuote, 'we"ird'), 'config', 'user.email', 'a@example.com');
  git(join(wQuote, 'we"ird'), 'config', 'user.name', 'Test');

  writeFileSync(join(wQuote, 'we"ird', 'one'), 'changed\n');
  assert.equal(wordsFor(askSpace(wQuote)), '1 uncommitted file');
  git(join(wQuote, 'we"ird'), 'stash', 'push', '-q', '-m', 'weird stash');
  assert.equal(wordsFor(askSpace(wQuote)), '1 stash');
  git(join(wQuote, 'we"ird'), 'update-ref', '-d', 'refs/stash');

  const savedDotGit = readFileSync(join(wQuote, 'we"ird', '.git'), 'utf8');
  rmSync(join(wQuote, 'we"ird', '.git'));
  assert.throws(() => askSpace(wQuote), 'non-empty submodule without .git must fail closed');
  writeFileSync(join(wQuote, 'we"ird', '.git'), savedDotGit);

  writeFileSync(join(wQuote, '.git', 'modules', 'we"ird', 'index'), Buffer.from('DIRC\x00\x00'));
  assert.throws(() => askSpace(wQuote), 'broken submodule index must fail closed');

  // Clean clone with submodule at release tag on no branch = clean; without reflog = 1 commit.
  const libRel = join(root, 'lib-rel');
  make(libRel);
  git(libRel, 'checkout', '-q', '-b', 'rel');
  writeFileSync(join(libRel, 'r'), 'r\n');
  git(libRel, 'add', 'r');
  git(libRel, 'commit', '-q', '-m', 'rel');
  git(libRel, 'tag', 'v1');
  git(libRel, 'checkout', '-q', 'main');
  const oRel = join(root, 'o-rel');
  make(oRel);
  git(oRel, 'submodule', 'add', '-q', libRel, 'sub');
  git(join(oRel, 'sub'), 'checkout', '-q', 'v1');
  git(oRel, 'add', 'sub');
  git(oRel, 'commit', '-q', '-m', 'pin v1');
  git(libRel, 'branch', '-q', '-D', 'rel');

  const wRel = join(root, 'w-rel');
  git(root, 'clone', '-q', '--recurse-submodules', oRel, wRel);
  assert.equal(wordsFor(askSpace(wRel)), 'all pushed');
  rmSync(join(wRel, '.git', 'modules', 'sub', 'logs', 'HEAD'));
  assert.equal(wordsFor(askSpace(wRel)), '1 unpushed commit');

  // Commit made in removed linked worktree still counts when checked out or tagged.
  const oWt = join(root, 'o-wt');
  make(oWt);
  const wWt = join(root, 'w-wt');
  git(root, 'clone', '-q', oWt, wWt);
  git(wWt, 'config', 'user.email', 'a@example.com');
  git(wWt, 'config', 'user.name', 'Test');
  const wtGone = join(wWt, 'wt');
  git(wWt, 'worktree', 'add', '-q', '--detach', wtGone);
  writeFileSync(join(wtGone, 'work.txt'), 'agent work\n');
  git(wtGone, 'add', 'work.txt');
  git(wtGone, 'commit', '-q', '-m', 'agent work');
  const agentCommit = git(wtGone, 'rev-parse', 'HEAD').trim();
  git(wWt, 'worktree', 'remove', '--force', wtGone);
  git(wWt, 'checkout', '-q', agentCommit);
  assert.equal(wordsFor(askSpace(wWt)), '1 unpushed commit');
  git(wWt, 'tag', 'mine');
  git(wWt, 'checkout', '-q', 'main');
  assert.equal(wordsFor(askSpace(wWt)), '1 unpushed commit');

  // Stash in submodule of linked worktree after branch switch (.git/worktrees/wt/modules/sub) and third/worktrees/lib.
  const oWtSub = join(root, 'o-wt-sub');
  make(oWtSub);
  const wWtSub = join(root, 'w-wt-sub');
  git(root, 'clone', '-q', oWtSub, wWtSub);
  git(wWtSub, 'config', 'user.email', 'a@example.com');
  git(wWtSub, 'config', 'user.name', 'Test');
  const wtSub = join(wWtSub, 'wt');
  git(wWtSub, 'worktree', 'add', '-q', wtSub, '-b', 'other');
  git(wtSub, 'submodule', 'add', '-q', lib, 'sub');
  git(wtSub, 'commit', '-q', '-m', 'add sub');
  git(join(wtSub, 'sub'), 'config', 'user.email', 'a@example.com');
  git(join(wtSub, 'sub'), 'config', 'user.name', 'Test');
  writeFileSync(join(wtSub, 'sub', 'one'), 'stashed\n');
  git(join(wtSub, 'sub'), 'stash', 'push', '-q', '-m', 'stash');
  git(wtSub, 'checkout', '-q', '-f', '--detach', 'main');
  rmSync(join(wtSub, 'sub'), { recursive: true, force: true });
  assert.match(wordsFor(askSpace(wWtSub)), /\b1 stash\b/);

  const oNamedWt = join(root, 'o-named-wt');
  make(oNamedWt);
  const wNamedWt = join(root, 'w-named-wt');
  git(root, 'clone', '-q', oNamedWt, wNamedWt);
  git(wNamedWt, 'config', 'user.email', 'a@example.com');
  git(wNamedWt, 'config', 'user.name', 'Test');
  git(wNamedWt, 'checkout', '-q', '-b', 'with-sub');
  git(wNamedWt, 'submodule', 'add', '-q', lib, 'third/worktrees/lib');
  git(wNamedWt, 'commit', '-q', '-m', 'add third/worktrees/lib');
  git(join(wNamedWt, 'third', 'worktrees', 'lib'), 'config', 'user.email', 'a@example.com');
  git(join(wNamedWt, 'third', 'worktrees', 'lib'), 'config', 'user.name', 'Test');
  writeFileSync(join(wNamedWt, 'third', 'worktrees', 'lib', 'one'), 'stashed\n');
  git(join(wNamedWt, 'third', 'worktrees', 'lib'), 'stash', 'push', '-q', '-m', 'stash');
  git(wNamedWt, 'checkout', '-q', '-f', 'main');
  rmSync(join(wNamedWt, 'third'), { recursive: true, force: true });
  assert.match(wordsFor(askSpace(wNamedWt)), /\b1 stash\b/);

  // Unrelated folder at an old linked worktree path is ignored.
  const oFakeWt = join(root, 'o-fake-wt');
  make(oFakeWt);
  const wFakeWt = join(root, 'w-fake-wt');
  git(root, 'clone', '-q', oFakeWt, wFakeWt);
  const oldWtPath = join(root, 'occupied-wt');
  git(wFakeWt, 'worktree', 'add', '-q', '--detach', oldWtPath);
  rmSync(oldWtPath, { recursive: true, force: true });
  mkdirSync(oldWtPath);
  assert.equal(wordsFor(askSpace(wFakeWt)), 'all pushed');
});
