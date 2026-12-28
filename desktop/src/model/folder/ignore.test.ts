import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { IgnoreFile } from './ignore.ts';

/** Folders have a slash at the end here, and come before what is in them. */
const TREE = [
  ...['a', 'b', 'ab', 'a b', 'a ', '.a', 'a.log', 'b.log', 'a[b', 'a]', 'a-b', 'a*', '#a', '!a', 'a1', 'foo', 'bar', 'xfoo', 'foox', '\\a', 'a.b.c', 'node_modules'],
  ...['d/', 'd/a', 'd/b', 'd/foo', 'd/a.log', 'd/d/', 'd/d/a', 'd/d/foo', 'd/d/d/', 'd/d/d/a', 'd/d/d/foo', 'd/bar', 'd/d/bar'],
  ...['dfoo/', 'dfoo/a', 'dfoo/d/', 'dfoo/d/foo', 'log/', 'log/a.log', 'log/d/', 'log/d/b.log', 'foo.d/', 'foo.d/foo', 'foo.d/node_modules/', 'foo.d/node_modules/a'],
];

const FOLDERS = new Set(TREE.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1)));
const PATHS = TREE.map((path) => path.replace(/\/$/, ''));

/** What Git ignores, for each text of a `.gitignore`. */
function askGit(t: { after(fn: () => void): void }): (text: string) => string[] {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-ignore-'));
  t.after(() => rmSync(folder, { recursive: true }));
  // Without the settings of whoever runs the test.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args: string[], input = '') => {
    try {
      return execFileSync('git', args, { cwd: folder, input, env, stdio: 'pipe' }).toString();
    } catch (error) {
      // 1 means that nothing is ignored.
      if ((error as { status?: number }).status === 1) return '';
      throw error;
    }
  };
  git(['init', '--quiet']);
  git(['config', 'core.ignorecase', 'false']);
  for (const path of PATHS) FOLDERS.has(path) ? mkdirSync(join(folder, path)) : writeFileSync(join(folder, path), '');
  return (text) => {
    writeFileSync(join(folder, '.gitignore'), text);
    return git(['check-ignore', '--no-index', '--stdin', '-z'], PATHS.join('\0'))
      .split('\0')
      .filter(Boolean);
  };
}

/** What is in an ignored folder is ignored too, whatever another pattern says. */
function ignored(text: string): string[] {
  const file = new IgnoreFile(text);
  const all = new Set<string>();
  for (const path of PATHS) {
    if (all.has(path.slice(0, Math.max(0, path.lastIndexOf('/')))) || file.ignores(path, FOLDERS.has(path))) all.add(path);
  }
  return [...all];
}

const CASES = [
  ...['a', '/a', 'a/', 'd', 'd/', '/d/', 'd/a', '/d/a', '*.log', '*', '/*', '*/', 'd/*', 'd/*/a', '**', '**/a', '/**/a', 'd/**', '**/d', '**/d/', 'd/**/foo', 'd/**/a', 'log/**/*.log', '***/a', 'd/***/a', 'd/d**', 'd**/foo', 'x**/foo', 'd**foo', 'f**.log', 'foo.d/node_modules', 'node_modules'],
  ...['?', 'a?', '?.log', 'd?a', 'd/?', '[ab]', '[a-c]', '[!a]', '[^a]', '[!a-b].log', 'a[[]b', '[[]', '[]]', 'a[]]', 'a[]-a]', '[a-]b', 'a[-]b', 'a[a-]b', 'a[!x]b', '[b-a]', '[z-a]b', 'a[', '[a', '[', '[]', '[!]', 'a[\\]]', '[\\a-c]', '[a-\\c]', '[a\\-c]b', 'd[/]a', 'd[!x]a'],
  ...['[[:alpha:]]', '[[:digit:]]', 'a[[:digit:]]', '[[:upper:]]', '[[:punct:]]a', 'a[[:space:]]', 'a[[:blank:]]b', '[[:nothing:]]', '[[:alpha:]', '[[:alpha]]', '[[:alpha:]-z]', '[![:alpha:]]a'],
  ...['\\#a', '#a', '\\!a', '!a', '\\a', '\\\\a', 'a\\', 'a\\*', '\\*', 'a\\ ', 'a ', 'a  ', 'a\\  ', 'a b ', 'a\\ b', '\\d/a', 'd\\/a', '**\\/a', ' a', '\ta', 'a\t', '', ' ', '/', '//', 'd//', '/d//a', '!', '!/', '\\'],
  ...['*\n!a', '*\n!d\n!d/a', '*\n!d/\nd/*\n!d/a', '/*\n!/d\n/d/*\n!/d/foo', '*.log\n!b.log', '!b.log\n*.log', 'd\n!d/a', '**/foo\n!d/d/foo', '*.log\r\n!a.log\r\n', '\uFEFFa', 'a\n\n\nb', 'a\n#b\n#!b', '!a\na', 'foo\n!foo/'],
];

test('ignores what Git ignores', (t) => {
  const git = askGit(t);
  for (const text of CASES) assert.deepEqual(ignored(text), git(text), JSON.stringify(text));
});

test('ignores what Git ignores, for patterns that nobody would write', (t) => {
  const git = askGit(t);
  // Always the same ones.
  let seed = 7;
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  const pieces = ['a', 'b', 'd', 'foo', 'log', '.', '/', '/', '*', '*', '**', '?', '[', ']', '!', '^', '-', '\\', ' ', '[ab]', '[!a]', '[[:alpha:]]'];
  const pattern = () => Array.from({ length: 1 + random(6) }, () => pieces[random(pieces.length)]).join('');
  for (let i = 0; i < 100; i++) {
    const text = Array.from({ length: 1 + random(4) }, pattern).join('\n');
    assert.deepEqual(ignored(text), git(text), JSON.stringify(text));
  }
});
