/**
 * Runs a build, unless the same sources have been built before in any worktree of this PC. Then
 * it only copies the results.
 *
 *     node tools/reuse.ts NAME --from PATH... --to PATH... -- COMMAND...
 *
 * --from has everything that the build reads: files and folders, without what Git ignores. --to
 * has what it writes. Both are relative to the root of the repository. If another worktree builds
 * the same right now, this waits for it. The results are in `.cache/built` of the main worktree.
 *
 * With REUSE=no in the environment, the command always runs, and nothing is stored.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cacheDir } from './cache.ts';

/** How many results to keep of each build. */
const KEEP = 40;
/** Whoever builds for longer than this has probably died, in milliseconds. */
const PATIENCE = 40 * 60_000;

const root = join(import.meta.dirname, '..');

const [name, ...rest] = process.argv.slice(2);
const list = (start: string, end: string) => rest.slice(rest.indexOf(start) + 1, rest.indexOf(end));
const [from, to] = [list('--from', '--to'), list('--to', '--')];
const command = rest.slice(rest.indexOf('--') + 1);
if (!name || !from.length || !to.length || !command.length) {
  console.error('usage: node tools/reuse.ts NAME --from PATH... --to PATH... -- COMMAND...');
  process.exit(2);
}

/** Changes with every file that the build reads, and with the tools. Undefined for a copy without Git. */
function digest(): string | undefined {
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tools/env.sh', ...from];
  const { status, stdout } = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status !== 0) return undefined;
  const hash = createHash('sha256').update(JSON.stringify([name, to, process.platform, process.arch]));
  for (const file of [...new Set(stdout.split('\0'))].sort()) {
    const path = join(root, file);
    if (!file || !existsSync(path)) continue;
    hash.update(`${file}\0`).update(createHash('sha256').update(readFileSync(path)).digest());
  }
  return hash.digest('hex').slice(0, 24);
}

function* filesIn(path: string): Generator<string> {
  if (!statSync(path).isDirectory()) return void (yield path);
  for (const entry of readdirSync(path)) yield* filesIn(join(path, entry));
}

/** Replaces file by file, so that a program that reads them never sees half of one. */
function copy(source: string, target: string): void {
  const wanted = new Set<string>();
  for (const file of filesIn(source)) {
    const place = join(target, relative(source, file));
    const half = `${place}.${process.pid}`;
    wanted.add(place);
    mkdirSync(dirname(place), { recursive: true });
    cpSync(file, half, { mode: constants.COPYFILE_FICLONE });
    // Others compare times to see whether something is older than its sources.
    utimesSync(half, new Date(), new Date());
    renameSync(half, place);
  }
  for (const file of filesIn(target)) if (!wanted.has(file)) rmSync(file);
}

function build(): void {
  const [program, ...args] = command;
  const { status, error } = spawnSync(program!, args, { cwd: root, stdio: 'inherit', env: { ...process.env, REUSE: 'no' } });
  if (error) console.error(String(error));
  if (status !== 0) process.exit(status ?? 1);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Creates the folder that says who builds, or waits until the result is there. */
async function claim(lock: string, result: string): Promise<boolean> {
  for (let isFirst = true; !existsSync(result); isFirst = false) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      return true;
    } catch {
      if (isFirst) console.error(`${name}: another worktree builds the same right now`);
    }
    await sleep(500);
    try {
      const owner = Number(readFileSync(join(lock, 'pid'), 'utf8'));
      if (!isAlive(owner) || Date.now() - statSync(lock).mtimeMs > PATIENCE) rmSync(lock, { recursive: true, force: true });
    } catch {
      // It has just finished, or has not written its number yet.
    }
  }
  return false;
}

const key = process.env.REUSE === 'no' ? undefined : digest();
if (!key) {
  build();
  process.exit(0);
}

const store = join(cacheDir, 'built', name);
const result = join(store, key);
const lock = `${result}.lock`;
mkdirSync(store, { recursive: true });

if (await claim(lock, result)) {
  process.on('exit', () => rmSync(lock, { recursive: true, force: true }));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(1));
  build();
  // Somebody may have changed a file during the build. Then nobody knows what this was made of.
  if (digest() === key) {
    const half = `${result}.${process.pid}`;
    for (const path of to) copy(join(root, path), join(half, path));
    renameSync(half, result);
  }
  const results = readdirSync(store).filter((entry) => !entry.includes('.')).map((entry) => join(store, entry));
  const byAge = results.map((path) => ({ path, used: statSync(path).mtimeMs })).sort((a, b) => b.used - a.used);
  for (const { path } of byAge.slice(KEEP)) rmSync(path, { recursive: true, force: true });
} else {
  for (const path of to) copy(join(result, path), join(root, path));
  utimesSync(result, new Date(), new Date());
  console.error(`${name}: the same sources have been built before, so this took their result`);
}
