// Brings files of the PC into Cauldron's own home folder, where containers can get them from.

import type { CauldronClient } from '@cauldron/api-client';

const HOST = { host: true } as const;
/** It is for logins and settings, and nobody means to keep a whole project there. */
const MOST = { files: 500, bytes: 50e6 };
/** As the programs themselves make such files: nobody else can read them. */
const MODE = 0o600;

/** `name` is `~/.aws`, and `files` is one file or everything in one folder. */
export async function storeFiles(api: Pick<CauldronClient['files'], 'write' | 'createFolder'>, name: string, files: readonly File[]): Promise<void> {
  if (files.length > MOST.files || files.reduce((sum, { size }) => sum + size, 0) > MOST.bytes) {
    throw new Error(`This is too much for ${name}: at most ${MOST.files} files with ${MOST.bytes / 1e6} MB fit.`);
  }
  if (name.split('/').includes('..')) throw new Error(`${name} is not a place for files.`);
  const target = name.replace(/^~/, '/root');
  const folders = new Set<string>();
  for (const file of files) {
    // Its path begins with the name that the folder has on the PC.
    const [, ...rest] = file.webkitRelativePath.split('/');
    const path = [target, ...rest].join('/');
    const folder = path.slice(0, path.lastIndexOf('/'));
    if (!folders.has(folder)) await api.createFolder(HOST, folder);
    folders.add(folder);
    await api.write(HOST, path, new Uint8Array(await file.arrayBuffer()), { mode: MODE });
  }
}
