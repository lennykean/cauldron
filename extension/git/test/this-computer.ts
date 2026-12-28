// An environment for tests: this computer's programs and files take the place of a container's. Git finds nothing
// of the person who runs the tests: no settings, and no logins.

import { spawn } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ApiError, type FileEntry, type FileType } from '@cauldron/api-client';
import type { Environment, Program } from '../src/environment.ts';

export async function thisComputer({ edit = async () => {} }: { edit?: Environment['edit'] } = {}): Promise<Environment> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'cauldron-git-')));
  await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.com\n[init]\n\tdefaultBranch = main\n');
  const env = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config') };
  return {
    home,
    folder: home,
    env,
    place: { container: 'test' },
    files: files as unknown as Environment['files'],
    edit,
    spawn: (command, args, options) => start(command, args, { cwd: options?.cwd, env: { ...env, ...options?.env } }),
  };
}

function start(command: string, args: readonly string[] = [], options: { cwd?: string; env: Record<string, string | undefined> }): Program {
  const child = spawn(command, args, options);
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  ended.catch(() => {});
  child.stdin.on('error', () => {});
  return {
    stdin: Writable.toWeb(child.stdin),
    stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
    ended,
    pid: Promise.resolve(child.pid!),
    kill: (signal) => void child.kill(signal as NodeJS.Signals),
  };
}

/** What the engine answers to requests for files. */
const files = {
  list: (_place: unknown, path: string) => answer(async () => {
    const entries = await Promise.all((await readdir(path)).map((name) => entryOf(join(path, name), name).catch(() => undefined)));
    // Other programs remove their files from /tmp in between.
    return entries.filter((entry) => entry !== undefined);
  }),
  read: (_place: unknown, path: string) => answer(() => readFile(path)),
  write: (_place: unknown, path: string, data: Uint8Array) => answer(() => writeFile(path, data)),
  createFolder: (_place: unknown, path: string) => answer(() => mkdir(path, { recursive: true })),
  move: (_place: unknown, from: string, to: string) => answer(() => rename(from, to)),
  remove: (_place: unknown, path: string) => answer(() => rm(path, { recursive: true })),
};

async function answer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new ApiError(code === 'ENOENT' ? 404 : code === 'ENOTDIR' ? 409 : 500, message);
  }
}

async function entryOf(path: string, name: string): Promise<FileEntry> {
  const found = await lstat(path);
  const entry = { name, size: found.size, mode: found.mode & 0o7777, user: found.uid, group: found.gid, modified: found.mtimeMs };
  if (!found.isSymbolicLink()) return { ...entry, type: typeOf(found) };
  return { ...entry, type: 'symlink', targetType: await stat(path).then(typeOf, () => null) };
}

const typeOf = (found: Stats): FileType => (found.isDirectory() ? 'directory' : found.isFile() ? 'file' : ('other' as FileType));
