import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCodeArgs, resolvePath, splitLocation } from '../src/code-args.ts';

test('resolvePath normalizes relative and absolute POSIX paths', () => {
  assert.equal(resolvePath('/workspaces/shelf/api', 'src/db.ts'), '/workspaces/shelf/api/src/db.ts');
  assert.equal(resolvePath('/workspaces/shelf/api', '../web/index.html'), '/workspaces/shelf/web/index.html');
  assert.equal(resolvePath('/workspaces/shelf/api', '/etc/hosts'), '/etc/hosts');
  assert.equal(resolvePath('/workspaces/shelf', './a//b/./c'), '/workspaces/shelf/a/b/c');
});

test('splitLocation extracts trailing line and column numbers', () => {
  assert.deepEqual(splitLocation('src/db.ts:12:4'), { path: 'src/db.ts', line: 12, column: 4 });
  assert.deepEqual(splitLocation('src/db.ts:12'), { path: 'src/db.ts', line: 12 });
  assert.deepEqual(splitLocation('src/db.ts'), { path: 'src/db.ts' });
  assert.deepEqual(splitLocation('src/db.ts:0'), { path: 'src/db.ts:0' });
});

test('parseCodeArgs handles files, --goto, --diff, --wait, stdin, and errors', () => {
  assert.deepEqual(parseCodeArgs(['src/db.ts'], '/workspaces/shelf/api'), {
    kind: 'open',
    targets: [{ path: '/workspaces/shelf/api/src/db.ts' }],
    goto: false,
    wait: false,
  });
  assert.deepEqual(parseCodeArgs(['-g', 'src/db.ts:10:3', '-w'], '/workspaces/shelf/api'), {
    kind: 'open',
    targets: [{ path: '/workspaces/shelf/api/src/db.ts', line: 10, column: 3 }],
    goto: true,
    wait: true,
  });
  assert.deepEqual(parseCodeArgs(['--diff', 'a.ts', 'b.ts'], '/workspaces/shelf'), {
    kind: 'diff',
    left: '/workspaces/shelf/a.ts',
    right: '/workspaces/shelf/b.ts',
    wait: false,
  });
  assert.deepEqual(parseCodeArgs(['-'], '/workspaces/shelf'), { kind: 'stdin', wait: false });
  assert.deepEqual(parseCodeArgs(['--wait', '-'], '/workspaces/shelf'), { kind: 'stdin', wait: true });
  assert.equal(parseCodeArgs(['--help'], '/workspaces/shelf').kind, 'help');
  assert.equal(parseCodeArgs([], '/workspaces/shelf').kind, 'help');
  assert.equal(parseCodeArgs(['--bogus', 'a.ts'], '/workspaces/shelf').kind, 'error');
  assert.equal(parseCodeArgs(['--diff', 'only-one.ts'], '/workspaces/shelf').kind, 'error');
});
