/** Stores as files in an ordinary folder, for Node. */

import { closeSync, constants, existsSync, fsyncSync, ftruncateSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SettingsStorage } from './stored-value.ts';

/** Says which process uses the folder. */
const LOCK = 'in-use';
/** Encrypts the person's logins. Next to them, it only helps if somebody copies single files. */
const KEY = 'key';
const KEY_LENGTH = 32;

/**
 * Keeps other processes away from a folder until the result is called. Two engines in one folder
 * would destroy each other's files.
 */
export async function reserve(folder: string): Promise<() => void> {
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, LOCK);
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const owner = Number(readFileSync(lock, 'utf8'));
    if (owner === process.pid || isRunning(owner)) throw new Error(`${folder} is in use by process ${owner}. If that is something else, delete ${lock}`);
    rmSync(lock, { force: true });
  }
  return () => rmSync(lock, { force: true });
}

function isRunning(process_: number): boolean {
  try {
    // Signal 0 only asks.
    process.kill(process_, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function openStorage(folder: string): Promise<SettingsStorage> {
  await mkdir(folder, { recursive: true });
  // The number of an open store is that of its file.
  return {
    async open(name, access) {
      const path = join(folder, name);
      return openSync(path, access === 'write' ? constants.O_RDWR | constants.O_CREAT : constants.O_RDONLY);
    },
    close: closeSync,
    read(store, at, buffer) {
      let done = 0;
      for (let count; done < buffer.length; done += count) {
        count = readSync(store, buffer, done, buffer.length - done, at + done);
        if (count === 0) break;
      }
      return done;
    },
    write(store, at, data) {
      for (let done = 0; done < data.length; ) done += writeSync(store, data, done, data.length - done, at + done);
    },
    size: (store) => fstatSync(store).size,
    resize: ftruncateSync,
    flush: fsyncSync,
    rename: (from, to) => rename(join(folder, from), join(folder, to)),
    delete: (name) => rm(join(folder, name), { force: true }),
    list: async () => (await readdir(folder)).filter((name) => name !== LOCK && name !== KEY),
    async used() {
      const sizes = await Promise.all((await readdir(folder)).map((name) => stat(join(folder, name)).then(({ size }) => size, () => 0)));
      return sizes.reduce((sum, size) => sum + size, 0);
    },
  };
}

export async function openKey(folder: string): Promise<CryptoKey> {
  const path = join(folder, KEY);
  let key: Uint8Array<ArrayBuffer> = existsSync(path) ? readFileSync(path) : new Uint8Array();
  // It is only used once all of it is on the disk. So a shorter one was never used.
  if (key.length < KEY_LENGTH) {
    key = crypto.getRandomValues(new Uint8Array(KEY_LENGTH));
    writeFileSync(path, key, { mode: 0o600, flush: true });
  }
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
