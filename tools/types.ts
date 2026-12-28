/**
 * Checks the types of every part that reads a file which this branch changes, also in the folder of another part. Whoever
 * changes something does not always know who uses it. Rust gets the lint of its part. tools/land.sh runs this.
 *
 *     node tools/types.ts [BRANCH]     compared with this branch, `live` if there is none
 *
 * A part is a folder with a package.json and a tsconfig.json.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const base = process.argv[2] ?? 'live';
const git = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(stderr);
  return stdout.split('\0').filter(Boolean);
};

const changed = new Set(git('diff', '--name-only', '-z', '--no-renames', `${base}...HEAD`));
const removed = new Set([...changed].filter((file) => !existsSync(join(root, file))));
// The templates are for others, and have a check of their own.
const parts = git('ls-files', '-z', '--', '*tsconfig.json').map(dirname).filter((part) => existsSync(join(root, part, 'package.json')) && !part.startsWith('templates/'));

const age = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** The folder with its packages: some parts belong to one above. */
const homeOf = (part: string): string => (part === '.' || existsSync(join(root, part, 'package-lock.json')) ? join(root, part) : homeOf(dirname(part)));

function install(part: string): boolean {
  const folder = homeOf(part);
  if (age(join(folder, 'node_modules/.package-lock.json')) > age(join(folder, 'package-lock.json'))) return true;
  return spawnSync('npm', ['ci', '--no-audit', '--no-fund', '--silent'], { cwd: folder, stdio: 'inherit' }).status === 0;
}

const tsc = (compiler: string, part: string, ...args: string[]) => spawnSync(compiler, ['-p', '.', '--noEmit', ...args], { cwd: join(root, part), encoding: 'utf8', maxBuffer: 1 << 28 });
const compilerOf = (part: string) => join(homeOf(part), 'node_modules/.bin/tsc');

let failures = 0;
/** Their scripts/check.ts can check only their Rust. */
const RUST = ['core', 'images'];
for (const part of RUST) {
  if (![...changed].some((file) => file.startsWith(`${part}/`) && /(\.rs|Cargo\.(toml|lock))$/.test(file))) continue;
  const { status } = spawnSync('node', ['scripts/check.ts', '--rust'], { cwd: join(root, part), stdio: ['ignore', 'ignore', 'inherit'] });
  console.log(`${status === 0 ? '✔' : '✖'} Rust of ${part}`);
  if (status !== 0) failures++;
}

if (![...changed].some((file) => /\.([cm]?[jt]sx?|json)$/.test(file))) process.exit(failures ? 1 : 0);

// Any compiler can say what a part reads.
const lister = [...parts, 'machine'].map(compilerOf).find((path) => existsSync(path)) ?? (install('machine') ? compilerOf('machine') : '');
/** Whoever has not built a part cannot help that. */
const IS_UNBUILT = /error TS2307: Cannot find module '[^']*\/dist\//;
for (const part of parts) {
  const { stdout } = tsc(lister, part, '--listFilesOnly');
  const files = stdout.split('\n').map((file) => relative(root, resolve(root, part, file)));
  // Whoever reads a file that is gone does not list it any more.
  const isReached = files.some((file) => changed.has(file)) || [...changed].some((file) => file.startsWith(`${part}/`) && /tsconfig\.json$|package(-lock)?\.json$/.test(file)) || removed.size > 0;
  if (!isReached) continue;
  if (!install(part)) {
    console.error(`${part}: its packages cannot be installed`);
    failures++;
    continue;
  }
  const { status, stdout: said, stderr } = tsc(compilerOf(part), part);
  const lines = `${said}${stderr}`.split('\n').filter(Boolean);
  const problems = lines.filter((line) => !IS_UNBUILT.test(line));
  const isGood = status === 0 || (lines.length > 0 && !problems.length);
  console.log(`${isGood ? '✔' : '✖'} types of ${part}${problems.length < lines.length ? ', which is not built here' : ''}`);
  if (isGood) continue;
  failures++;
  console.log(problems.slice(0, 15).map((line) => `    ${line}`).join('\n'));
}
process.exit(failures ? 1 : 0);
