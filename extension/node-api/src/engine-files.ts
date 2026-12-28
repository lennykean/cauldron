// The files of a container or a volume through the engine, with errors as in Node.

import { ApiError, type CauldronClient, type FileEntry, type FilePlace } from '@cauldron/api-client';
import { systemError, type Entry, type EntryType, type HostFiles } from './host.ts';

const types: Partial<Record<FileEntry['type'], EntryType>> = { file: 'file', directory: 'directory', symlink: 'symlink' };
const toEntry = ({ type, targetType: _, ...entry }: FileEntry): Entry => ({ ...entry, type: types[type] ?? 'other' });

export function engineFiles({ files }: CauldronClient, place: FilePlace): HostFiles {
  return {
    async stat(path, follow) {
      const found = await files.stat(place, path, { follow }).catch(problem('stat', path));
      return { ...toEntry(found), path: found.path ?? path };
    },
    list: async (path) => (await files.list(place, path).catch(problem('scandir', path, 'ENOTDIR'))).map(toEntry),
    read: (path) => files.read(place, path).catch(problem('open', path, 'EISDIR')),
    write: (path, data) => files.write(place, path, data).catch(problem('open', path, 'EISDIR')),
    createFolder: (path) => files.createFolder(place, path).catch(problem('mkdir', path, 'ENOTDIR')),
    move: (from, to) => files.move(place, from, to).catch(problem('rename', from)),
    remove: (path) => files.remove(place, path).catch(problem('unlink', path)),
  };
}

/** `conflict` is the code for a folder in the place of a file, or the other way round. */
function problem(syscall: string, path: string, conflict = 'EINVAL') {
  return (error: unknown): never => {
    if (!(error instanceof ApiError)) throw error;
    // The message about an upload has no status of its own.
    const isMissing = error.status === 404 || /^There is no /.test(error.message);
    const code = isMissing ? 'ENOENT' : error.status === 409 ? conflict : error.status === 403 ? 'EACCES' : 'EIO';
    throw Object.assign(systemError(code, syscall, path), { cause: error });
  };
}
