// This PC as the computer behind the modules, so that they can be compared with Node's own.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as now from 'node:fs';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { Duplex, Readable, Writable } from 'node:stream';
import type { Entry, Host } from '../src/host.ts';

const entry = (path: string, stats: Stats): Entry => ({
  name: basename(path),
  type: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'other',
  size: stats.size,
  mode: stats.mode & 0o7777,
  user: stats.uid,
  group: stats.gid,
  modified: stats.mtimeMs,
});

export const thisPc: Host = {
  home: homedir(),
  user: userInfo().username,
  env: process.env as Record<string, string>,
  spawn(command, args, options) {
    const child = spawn(command, args, options);
    const pid = new Promise<number>((resolve, reject) => child.once('spawn', () => resolve(child.pid!)).once('error', reject));
    const ended = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => child.once('close', (code, signal) => resolve({ code, signal })).once('error', reject));
    pid.catch(() => {});
    return {
      stdin: Writable.toWeb(child.stdin),
      stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
      ended,
      pid,
      kill: (signal) => void child.kill(signal as NodeJS.Signals),
    };
  },
  killTree: async (pid, signal) => void process.kill(pid, signal),
  async isAlive(pid) {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  },
  async connect(port) {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    return Duplex.toWeb(socket) as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  },
  files: {
    stat: async (path, follow) => ({ ...entry(path, await (follow ? fs.stat : fs.lstat)(path)), path: follow ? await fs.realpath(path) : path }),
    list: async (path) => Promise.all((await fs.readdir(path)).map(async (name) => entry(name, await fs.lstat(join(path, name))))),
    read: (path) => fs.readFile(path),
    write: (path, data) => fs.writeFile(path, data),
    createFolder: async (path) => void (await fs.mkdir(path, { recursive: true })),
    move: (from, to) => fs.rename(from, to),
    remove: (path) => fs.rm(path, { recursive: true }),
  },
  filesSync: {
    stat(path, follow) {
      const found = entry(path, (follow ? now.statSync : now.lstatSync)(path));
      return { ...found, path: follow ? now.realpathSync(path) : path, target: found.type === 'symlink' ? now.readlinkSync(path) : undefined };
    },
    list: (path) => now.readdirSync(path).map((name) => entry(name, now.lstatSync(join(path, name)))),
    read: (path) => now.readFileSync(path),
    write: (path, data) => now.writeFileSync(path, data),
    createFolder: (path) => void now.mkdirSync(path, { recursive: true }),
    move: (from, to) => now.renameSync(from, to),
    remove: (path) => now.rmSync(path, { recursive: true }),
    watch(folder, recursive, listener) {
      const watcher = now.watch(folder, { recursive }, (event, name) => listener(event, join(folder, name!)));
      return () => watcher.close();
    },
    poll(look) {
      const timer = setInterval(look, 20);
      return () => clearInterval(timer);
    },
  },
};
