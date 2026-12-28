// What is in a folder of a volume or a container, while somebody looks at it.

import { isUnsupported, type FileEntry, type FilePlace } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useState } from 'react';
import { useEngine } from './engine.ts';

/** Programs change files, and nothing tells about it. So this looks again. */
const LOOK_AGAIN = 2500;

export interface FolderState {
  /** The folder that the entries are from. While the next one loads, that is still the one before. */
  path?: string;
  entries?: FileEntry[];
  error?: string;
  /** This engine has no way to look at files. A real Docker has none. */
  unsupported?: boolean;
}

export function useFolder(place: FilePlace, path: string): FolderState {
  const { cauldron } = useEngine();
  const [state, setState] = useState<FolderState>({});
  const where = JSON.stringify(place);
  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const entries = sortEntries(await cauldron.files.list(JSON.parse(where), path, { signal }));
          setState((last) => (last.path === path && JSON.stringify(last.entries) === JSON.stringify(entries) ? last : { path, entries }));
        } catch (error) {
          if (signal.aborted) return;
          const unsupported = isUnsupported(error);
          setState({ path, error: messageOf(error), unsupported });
          if (unsupported) return;
        }
      }
      if (!signal.aborted) timer = setTimeout(look, LOOK_AGAIN);
    };
    void look();
    return () => {
      stopped.abort();
      clearTimeout(timer);
    };
  }, [cauldron, where, path]);
  return state;
}

export const isFolder = ({ type, targetType }: FileEntry): boolean => type === 'directory' || targetType === 'directory';

/** Folders first, and then in the order that people expect: `file2` before `file10`. */
export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return entries.toSorted((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || a.name.localeCompare(b.name, 'en', { numeric: true }));
}
