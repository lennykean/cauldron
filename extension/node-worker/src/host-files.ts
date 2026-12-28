// Files that are there at once, as Node's modules want to have them.

import { systemError, type HostFiles, type HostFilesSync } from '@cauldron/node-api';
import { Watching, type SyncFiles } from '@cauldron/sync-files';

export function hostFiles(files: SyncFiles): HostFilesSync {
  const watching = new Watching(files);
  return {
    stat(path, follow) {
      const { entry, path: real } = files.find(path, { follow });
      return { ...entry, path: real };
    },
    list: (path) => files.list(path),
    read: (path) => files.read(path),
    write: (path, data) => files.write(path, data),
    createFolder: (path) => files.createFolder(path),
    move: (from, to) => files.move(from, to),
    remove: (path) => files.remove(path),
    watch: (folder, recursive, listener) => watching.folder(folder, { recursive }, listener),
    watchEntry: (path, listener) => watching.entry(path, listener),
    poll: (look, path) => watching.poll(look, path),
  };
}

/** The same for code that waits. */
export const promised = (files: HostFilesSync): HostFiles => ({
  stat: async (path, follow) => named('stat', path, () => files.stat(path, follow)),
  list: async (path) => named('scandir', path, () => [...files.list(path)]),
  read: async (path) => named('open', path, () => files.read(path)),
  write: async (path, data) => named('open', path, () => files.write(path, data)),
  createFolder: async (path) => named('mkdir', path, () => files.createFolder(path)),
  move: async (from, to) => named('rename', from, () => files.move(from, to)),
  remove: async (path) => named('unlink', path, () => files.remove(path)),
});

function named<T>(syscall: string, path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw systemError((error as { code?: string }).code ?? 'EIO', syscall, path);
  }
}
