// The archives of installed extensions, for the extension host. The page has them: see packs.ts next to its wall, in
// editor/overlay/src/vs/code/browser/installedExtensions.

import { inBlob, Pack, unpack, type Files, type Inflate, type StoreFiles } from '../../extension/extension-packs/src/index.ts';

/** The address of an extension in the store, as VS Code names it. */
export interface Location { scheme: string; authority: string; path: string; isMusl?: boolean }

/** Both come from the program, because Node's modules only exist there. */
export interface Tools { fs: Files; inflate: Inflate; unique: string; see?(path: string, data: Uint8Array): void }

export interface Packs {
  /** Writes the files of an extension into a folder, if it is not there yet. */
  unpack(location: Location, folder: string, tools: Tools): Promise<boolean>;
}

export function packsFrom(port: MessagePort, storeFiles: StoreFiles): Packs {
  const waiting = new Map<number, (answer: { pack?: Blob; problem?: string }) => void>();
  let last = 0;
  port.onmessage = ({ data }) => {
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  const ask = (location: Location) => new Promise<{ pack?: Blob; problem?: string }>((done) => {
    waiting.set(++last, done);
    port.postMessage({ id: last, location });
  });
  return {
    unpack(location, folder, { fs, inflate, unique, see }) {
      const open = async () => {
        const { pack, problem } = await ask(location);
        if (!pack) throw new Error(problem);
        return new Pack(inBlob(pack), inflate);
      };
      return unpack(open, folder, fs, unique, see, storeFiles);
    },
  };
}
