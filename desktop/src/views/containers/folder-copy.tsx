// A project from a folder on this computer: chosen or dropped, looked through, and sent as an archive.

import type { EnvironmentHome } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { browser } from '../../model/computer.ts';
import { askForFolder } from '../../model/folder/choose.ts';
import { contentsOf, droppedFolder, type Contents, type PcFolder } from '../../model/folder/folder.ts';
import { shortened } from '../../model/folder/left.ts';
import { bytes, plural } from '../../model/format.ts';
import { canRun } from '../../model/stack.ts';
import { Button } from '../../ui/button.tsx';
import { Working } from './suggestions.tsx';
import { Says } from './trouble.tsx';
import type { Create } from './use-beginning.ts';

/** A folder that is read, and the way to read it once more for the same purpose. */
interface Chosen {
  contents: Contents;
  home?: EnvironmentHome;
  readAgain(next: Next): () => Promise<boolean>;
}

type Next = (chosen: Chosen) => unknown;

interface Copy {
  name: string;
  files: number;
  bytes: number;
  /** Complete, but something is missing that only a drop brings along. */
  waits?: Chosen;
  /** Complete, and it could also only run. Somebody has to say which. */
  asks?: Chosen;
  error?: string;
}

export interface FolderCopy {
  copy: Copy | undefined;
  /** Asks for a folder. The browser only does that during a click. */
  choose(home?: EnvironmentHome): void;
  /** Somebody holds something over the view that could be a folder. */
  isOver: boolean;
  /** Belongs to the element where somebody can drop one. */
  dropArea: { onDragEnter(event: DragEvent): void; onDragOver(event: DragEvent): void; onDragLeave(event: DragEvent): void; onDrop(event: DragEvent): void };
  /** Copies it although something is missing. */
  goOn(): void;
  /** Shows what it starts, and opens no project. */
  onlyRun(): void;
  cancel(): void;
}

interface Others {
  /** Shows what a folder starts. */
  onRun(contents: Contents, readAgain: () => Promise<boolean>): void;
  /** Somebody has dropped a file, and no folder. */
  onFile(file: File): void;
}

/** `create` makes the project from the archive, and shows how far that is. */
export function useFolderCopy(create: Create, { onRun, onFile }: Others): FolderCopy {
  const [copy, setCopy] = useState<Copy>();
  const [isOver, setOver] = useState(false);
  const stopped = useRef(new AbortController());
  useEffect(() => () => stopped.current.abort(), []);

  const send: Next = ({ contents: { name, items, left }, home, readAgain }) => {
    setCopy(undefined);
    return create({ home, from: { folder: name, ...(left.length > 0 && { left: shortened(left) }) } }, { items, readAgain: readAgain(send) });
  };
  const run: Next = ({ contents, readAgain }) => {
    setCopy(undefined);
    onRun(contents, readAgain(run));
  };

  /** Without `next`, nobody has said yet what they want with it. */
  const read = async (folder: PcFolder, isDropped: boolean, next?: Next, home?: EnvironmentHome) => {
    stopped.current.abort();
    const { signal } = (stopped.current = new AbortController());
    setCopy({ name: folder.name, files: 0, bytes: 0 });
    // The browser goes on to look into a folder that somebody has dropped. A chosen one stays as it was, so it has to ask.
    const readAgain = (next: Next) => async () => {
      const fresh = isDropped ? folder : await askForFolder();
      if (fresh) void read(fresh, isDropped, next, home);
      return !!fresh;
    };
    try {
      const contents = await contentsOf(folder, { signal, onFound: (files, bytes) => setCopy({ name: folder.name, files, bytes }) });
      const { name, files, bytes, missing } = contents;
      const chosen = { contents, readAgain, home };
      if (missing.length > 0) return setCopy({ name, files, bytes, waits: chosen });
      // Whoever opens a folder has said what they want. Whoever drops one has not.
      if (!next && isDropped && canRun(contents.items)) return setCopy({ name, files, bytes, asks: chosen });
      await (next ?? send)(chosen);
    } catch (error) {
      if (!signal.aborted) setCopy({ name: folder.name, files: 0, bytes: 0, error: messageOf(error) });
    }
  };

  return {
    copy,
    choose(home) {
      void askForFolder().then((folder) => folder && read(folder, false, undefined, home));
    },
    isOver,
    dropArea: {
      // Without this, the editor around it would take the file and open it in a tab.
      onDragEnter: (event) => event.dataTransfer.types.includes('Files') && event.preventDefault(),
      onDragOver(event) {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setOver(true);
      },
      onDragLeave: ({ relatedTarget, currentTarget }) => currentTarget.contains(relatedTarget as Node | null) || setOver(false),
      onDrop(event) {
        setOver(false);
        const folder = droppedFolder(event.dataTransfer.items);
        const [file] = event.dataTransfer.files;
        if (!folder && !file) return;
        event.preventDefault();
        if (folder) void read(folder, true);
        else onFile(file!);
      },
    },
    goOn() {
      const chosen = copy?.waits ?? copy?.asks;
      if (chosen) void send(chosen);
    },
    onlyRun() {
      if (copy?.asks) run(copy.asks);
    },
    cancel() {
      stopped.current.abort();
      setCopy(undefined);
    },
  };
}

/** What happens to the folder, in the place of the suggestions. */
export function FolderCopyState({ copy, goOn, onlyRun, cancel }: Pick<FolderCopy, 'goOn' | 'onlyRun' | 'cancel'> & { copy: Copy }) {
  const { name, files, bytes: size, waits, asks, error } = copy;
  if (error !== undefined) {
    return (
      <Says text={`Cannot read ${name}: ${error}`}>
        <Button look="outlined" small onClick={cancel}>
          Close
        </Button>
      </Says>
    );
  }
  if (asks) {
    return (
      <Says text={`Open ${name} in the editor, or only run it?`}>
        <Button look="solid" small onClick={goOn} autoFocus>
          Open
        </Button>
        <Button look="outlined" small onClick={onlyRun}>
          Only Run…
        </Button>
        <Button small onClick={cancel}>
          Cancel
        </Button>
      </Says>
    );
  }
  if (!waits) return <Working text={`Reading ${name}${files > 0 ? `, ${plural(files, 'file')}, ${bytes(size)}` : ''}`} onCancel={cancel} />;
  const [first, ...others] = waits.contents.missing;
  return (
    <Says
      text={`${browser} leaves out the ${others.length > 0 ? `links ${first!.path} and ${others.length} more` : `link ${first!.path}`}. Drop ${name} here to include ${others.length > 0 ? 'them' : 'it'}.`}
    >
      <Button look="outlined" small onClick={goOn}>
        Copy Without {others.length > 0 ? 'Them' : 'It'}
      </Button>
      <Button small onClick={cancel}>
        Cancel
      </Button>
    </Says>
  );
}
