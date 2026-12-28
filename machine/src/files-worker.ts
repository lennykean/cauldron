// The files worker: what the engine and the editor do with the files of containers and
// volumes, whether or not a container runs. It can wait for the disk, which the kernel
// thread must not do. The work itself is in kernel/babayaga/src/file_service.
//
// The kernel thread opens a view: the files of a container with its volumes, or those of
// a volume. Whoever wants something from the machine then calls one method with the number
// of the view, which closes it. Archives do not pass through the kernel thread.

import { platform } from '#platform';
import type { OpenFiles } from './disk.ts';
import { GATE } from './file-service.ts';
import { commonImports, createSharedMemory, EEXIST, ENOENT, ENOTDIR, EROFS, Kernel, KernelError } from './kernel.ts';
import { patiently, troubleOf } from './patience.ts';
import { wrapPort } from './platform.ts';
import { serve, tell } from './rpc.ts';
import { type Bytes, type FileChange, type FileEdit, type FileInfo, type FolderEntry, RuntimeError } from './types.ts';

/** Addresses from `prepare_files`. */
export interface FilesAddresses {
  thread: number;
  stack: number;
}

/** What the kernel thread sends first. */
export interface FilesStart extends FilesAddresses {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  /** For the clock. */
  started: number;
}


/** What to show in a view. All of it has to stay open until the view is. */
export interface ViewSpec {
  /** At the top: a volume, or a container's own files. */
  files: OpenFiles;
  mounts: { files: OpenFiles; target: string; part: string; flags: number }[];
  /** Small files that the engine provides. */
  texts: { path: string; text: string }[];
}

interface View {
  /** Whose files they are. */
  place: string;
  /** Tells whoever reads or writes an archive that it is over. */
  stop?: (error: Error) => void;
  /** A watch may be requested after its view has already been superseded. */
  watch?: 'active' | 'stale';
}

/** How much to read or write at once. */
const PIECE = 256 * 1024;
/** How many milliseconds are between two looks at what has changed. */
const LOOK_AGAIN = 150;
const TEXT = 4096;
const MOUNTS_CHANGED = 'Something else is mounted now';

const CHANGES: FileChange['kind'][] = ['changed', 'added', 'deleted', 'moved'];
/** What `changed` returns if so much is different that one should look at everything. */
const TOO_MANY = 2;
/** What `changed_entries` returns if deleted names also exceeded the batch cap. */
const TOO_MANY_ALL = 3;
const KINDS: Record<number, RuntimeError['kind']> = { [ENOENT]: 'notFound', [EEXIST]: 'taken', [ENOTDIR]: 'notDirectory' };

const LINK = 0o120000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

class FilesWorker {
  readonly #kernel: Kernel;
  readonly #views = new Map<number, View>();
  /** Everything passes here, piece by piece. */
  #piece = 0;

  constructor({ module, memory, started, thread, stack }: FilesStart, shared: WebAssembly.Memory) {
    this.#kernel = new Kernel(module, { kernel: memory, program: memory, shared }, commonImports(memory, started, {
      panic: (text) => tell(platform.parent, 'panic', text),
      log: (text) => tell(platform.parent, 'log', text),
    }));
    this.#attach({ thread, stack });
  }

  #attach({ thread, stack }: FilesAddresses): void {
    // From here on, it has a stack of its own.
    this.#kernel.host.attach(thread, 0, stack);
    this.#kernel.files.close_all();
    this.#piece = this.#kernel.host.allocate(PIECE);
  }

  // --- For the kernel thread ----------------------------------------------------------------

  readonly methods = {
    /** `place` names whose files these are, for `leave`. */
    open: (place: string, spec: ViewSpec, count: number): number[] => {
      const views: number[] = [];
      try {
        while (views.length < count) views.push(this.#open(place, spec));
      } catch (error) {
        for (const view of views) this.#close(view);
        throw error;
      }
      return views;
    },
    /** Closes all views of a place, because it is going to be deleted. */
    leave: (place: string): void => {
      this.#leave(({ place: other }) => other === place, 'The files are gone');
    },
    /** Something else is mounted there now. Whoever follows the files has to look again. */
    renew: (place: string): void => {
      this.#leave((view) => {
        if (view.place !== place) return false;
        if (view.watch === 'active') return true;
        // Readers keep their view. A late request to follow it must ask for a new one.
        view.watch = 'stale';
        return false;
      }, MOUNTS_CHANGED);
    },
    /**
     * Stands still from the answer to this until the gate opens. With `isOver`, the kernel gets the
     * memory of another moment meanwhile.
     */
    hold: (gate: Int32Array, isOver: boolean): void => {
      if (isOver) this.#leave(() => true, 'The machine went to another moment');
      queueMicrotask(() => {
        Atomics.wait(gate, GATE.IS_OPEN, 0);
        if (isOver) this.#attach({ thread: gate[GATE.THREAD], stack: gate[GATE.STACK] });
      });
    },
    /** Confirms the worker has resumed and reattached after `hold`. */
    ready: (): void => {},
    /** Gives somebody else a way to call the methods below. */
    connect: (port: MessagePort): void => serve(wrapPort(port), this.forAll),
  };

  #open(place: string, { files, mounts, texts }: ViewSpec): number {
    const kernel = this.#kernel;
    const view = kernel.check(kernel.files.open(files), place);
    try {
      for (const { files, target, part, flags } of mounts) {
        const [path, inside] = [target, part].map((text) => encoder.encode(text).length);
        const result = kernel.withBytes(target + part, (address) => kernel.files.mount(view, files, address, path, inside, flags));
        // It can be missing until the next start, which then says so.
        if (result !== -ENOENT) kernel.check(result, target);
      }
      for (const { path, text } of texts) {
        const [target, content] = [path, text].map((text) => encoder.encode(text).length);
        kernel.check(kernel.withBytes(path + text, (address) => kernel.files.mount_file(view, address, target, content)), path);
      }
    } catch (error) {
      kernel.files.close(view);
      throw error;
    }
    this.#views.set(view, { place });
    return view;
  }

  /** Closes views, and tells those who use them why. */
  #leave(isMeant: (view: View) => boolean, why: string): void {
    for (const [number, view] of this.#views) {
      if (!isMeant(view)) continue;
      this.#close(number);
      view.stop?.(new RuntimeError('failed', why));
    }
  }

  #close(view: number): void {
    if (this.#views.delete(view)) this.#kernel.files.close(view);
  }

  // --- For everybody -----------------------------------------------------------------------------

  readonly forAll = {
    stat: (view: number, path: string): FileInfo | null => this.#use(view, () => {
      const result = this.#withPath(path, (address, length) => this.#kernel.files.stat(view, address, length));
      if (result === -ENOENT) return null;
      this.#check(view, result, path);
      const [{ name: _, targetMode: __, ...info }] = readInfos(this.#answer(view, path));
      return info;
    }),
    listFiles: (view: number, path: string): FolderEntry[] => this.#use(view, () => {
      this.#check(view, this.#withPath(path, (address, length) => this.#kernel.files.list(view, address, length)), path);
      return readInfos(this.#answer(view, path));
    }),
    changes: (view: number): FileChange[] => this.#use(view, () => {
      this.#check(view, this.#kernel.files.changes(view), 'The changes');
      return readChanges(this.#answer(view, 'The changes'));
    }),
    followFiles: (view: number, files = false): Bytes => this.#follow(view, files),
    size: (view: number): number => this.#use(view, () => this.#check(view, this.#kernel.files.size(view), 'The size')),
    close: (view: number): void => this.#close(view),
    editFiles: (view: number, path: string, edit: FileEdit): string | null => this.#use(view, () => {
      // The view used for an earlier check may have had different mounts.
      const mounted = (name: string) => {
        const result = this.#withPath(name, (address, length) => this.#kernel.files.includes_mount(view, address, length));
        return this.#check(view, result, name) === 1;
      };
      if (mounted(path)) return path;
      if (edit === 'check') return null;
      if (edit === 'remove') this.#remove(view, path);
      else if ('moveTo' in edit) this.#move(view, path, edit.moveTo, 'refuse');
      else {
        if (mounted(edit.exchangeWith)) return edit.exchangeWith;
        this.#move(view, path, edit.exchangeWith, 'exchange');
      }
      return null;
    }),
    compareFiles: (view: number, other: number | undefined, path: string, to: string, moving: boolean) => {
      try {
        this.#find(view);
        if (other !== undefined) this.#find(other);
        const [from, target] = [path, to].map((text) => encoder.encode(text).length);
        const result = this.#withPath(path + to, (address) => this.#kernel.files.compare(view, other ?? view, address, from, target, Number(moving)));
        return ['copy', 'same', 'overlap', 'rename'][this.#check(view, result, path)];
      } finally {
        this.#close(view);
        if (other !== undefined) this.#close(other);
      }
    },
    moveFile: (view: number, path: string, to: string, how: 'replace' | 'refuse' | 'exchange'): void =>
      this.#use(view, () => this.#move(view, path, to, how)),
    removeFiles: (view: number, path: string): void => this.#use(view, () => this.#remove(view, path)),
    readFiles: (view: number, path: string, name: string): Bytes => {
      const [from, to] = [path, name].map((text) => encoder.encode(text).length);
      return this.#stream(view, path, () =>
        this.#check(view, this.#withPath(path + name, (address) => this.#kernel.files.read(view, address, from, to)), path));
    },
    readLayer: (view: number): Bytes =>
      this.#stream(view, 'The layer', () => this.#check(view, this.#kernel.files.read_layer(view), 'The layer')),
    writeFiles: (view: number, path: string, archive: Bytes, { keepKind, rollback = false }: { keepKind: boolean; rollback?: boolean }): Promise<void> =>
      this.#write(view, path, archive, () =>
        this.#withPath(path, (address, length) => this.#kernel.files.unpack(view, address, length, Number(keepKind), Number(rollback)))),
    writeFile: (view: number, path: string, data: Bytes, { uid, gid }: { uid: number; gid: number }): Promise<void> =>
      this.#write(view, path, data, () =>
        this.#withPath(path, (address, length) => this.#kernel.files.replace(view, address, length, uid, gid))),
  };

  #withPath(path: string, use: (address: number, length: number) => number): number {
    return this.#kernel.withBytes(path, use);
  }

  #move(view: number, path: string, to: string, how: 'replace' | 'refuse' | 'exchange'): void {
    const [from, target] = [path, to].map((text) => encoder.encode(text).length);
    const mode = { replace: 0, refuse: 1, exchange: 2 }[how];
    this.#check(view, this.#withPath(path + to, (address) => this.#kernel.files.rename(view, address, from, target, mode)), path);
  }

  #remove(view: number, path: string): void {
    this.#check(view, this.#withPath(path, (address, length) => this.#kernel.files.remove(view, address, length)), path);
  }

  /** Does one thing with a view, and closes it. */
  #use<T>(view: number, act: () => T): T {
    try {
      this.#find(view);
      return act();
    } finally {
      this.#close(view);
    }
  }

  #find(number: number): View {
    const view = this.#views.get(number);
    if (!view) throw new RuntimeError('failed', 'The files are gone');
    return view;
  }

  /** Turns a negative result into an error that the engine understands. */
  #check(view: number, result: number, what: string): number {
    if (result >= 0) return result;
    const text = this.#kernel.with(TEXT, (address) =>
      this.#kernel.text(address, Math.max(0, this.#kernel.files.explain(view, address, TEXT))));
    // Docker's words. For what is mounted below, it has others, and those come from the kernel.
    if (!text && result === -EROFS) throw new RuntimeError('readOnly', 'mounted volume is marked read-only');
    if (!text) throw new RuntimeError(KINDS[-result] ?? 'failed', new KernelError(-result, what).message);
    // After a colon comes the reason.
    throw new RuntimeError(
      text.endsWith(':') && result === -EEXIST ? 'taken' : 'failed',
      text.endsWith(':') ? new KernelError(-result, text.slice(0, -1)).message : text,
    );
  }

  /** The next piece of an answer or an archive. It is empty at the end. */
  #next(view: number, what: string): Uint8Array<ArrayBuffer> {
    const count = this.#check(view, this.#kernel.files.next(view, this.#piece, PIECE), what);
    return this.#kernel.bytes(this.#piece, count).slice() as Uint8Array<ArrayBuffer>;
  }

  #answer(view: number, what: string): Uint8Array<ArrayBuffer> {
    const pieces: Uint8Array<ArrayBuffer>[] = [];
    for (let piece; (piece = this.#next(view, what)).length; ) pieces.push(piece);
    if (pieces.length === 1) return pieces[0];
    const all = new Uint8Array(pieces.reduce((size, { length }) => size + length, 0));
    let at = 0;
    for (const piece of pieces) {
      all.set(piece, at);
      at += piece.length;
    }
    return all;
  }

  /** Reads an archive as fast as somebody wants it. */
  #stream(number: number, what: string, begin: () => void): Bytes {
    try {
      const view = this.#find(number);
      begin();
      return new ReadableStream({
        start: (stream) => {
          view.stop = (error) => stream.error(error);
        },
        pull: (stream) => {
          try {
            const piece = this.#next(number, what);
            if (piece.length) return stream.enqueue(piece);
            stream.close();
          } catch (error) {
            stream.error(error);
          }
          this.#close(number);
        },
        cancel: () => this.#close(number),
      });
    } catch (error) {
      this.#close(number);
      throw error;
    }
  }

  /** Says in which folders or files something changes, until somebody cancels it or the files are gone. */
  #follow(number: number, files: boolean): Bytes {
    const view = this.#find(number);
    if (view.watch === 'stale') {
      this.#close(number);
      throw new RuntimeError('failed', MOUNTS_CHANGED);
    }
    const start = files ? this.#kernel.files.follow_entries(number) : this.#kernel.files.follow(number);
    this.#check(number, start, 'The changes');
    view.watch = 'active';
    const line = (news: object) => encoder.encode(`${JSON.stringify(news)}\n`);
    return new ReadableStream({
      start: (stream) => {
        view.stop = (error) => stream.error(error);
        stream.enqueue(line(files ? { entries: [] } : { paths: [] }));
      },
      // Nobody looks while the last line is still waiting. The kernel remembers what happens meanwhile.
      pull: async (stream) => {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN));
          // The number can belong to somebody else by now.
          if (this.#views.get(number) !== view) return;
          if (files) {
            const news = this.#changedEntries(number);
            if (news.entries?.length !== 0) return stream.enqueue(line(news));
          } else {
            const paths = this.#changed(number);
            if (paths?.length !== 0) return stream.enqueue(line({ paths }));
          }
        }
      },
      cancel: () => this.#close(number),
    });
  }

  /** The folders in which something has changed since the last time, or null if there are too many. */
  #changed(view: number): string[] | null {
    const result = this.#check(view, this.#kernel.files.changed(view), 'The changes');
    if (result === TOO_MANY) return null;
    return result ? readPaths(this.#answer(view, 'The changes')) : [];
  }

  /** The entries that have changed since the last time, or null (with deleted names when bounded) if there are too many. */
  #changedEntries(view: number): { entries: FileChange[] | null; deleted?: string[] } {
    const result = this.#check(view, this.#kernel.files.changed_entries(view), 'The changes');
    if (result === TOO_MANY) return { entries: null, deleted: readPaths(this.#answer(view, 'The changes')) };
    if (result === TOO_MANY_ALL) return { entries: null };
    return { entries: result ? readChanges(this.#answer(view, 'The changes')) : [] };
  }

  async #write(number: number, path: string, data: Bytes, begin: () => number): Promise<void> {
    const reader = data.getReader();
    const { files } = this.#kernel;
    const stopped = Promise.withResolvers<never>();
    stopped.promise.catch(() => {});
    try {
      this.#find(number).stop = stopped.reject;
      this.#check(number, begin(), path);
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), stopped.promise]);
        if (done) break;
        for (let at = 0; at < value.length; at += PIECE) {
          const piece = value.subarray(at, at + PIECE);
          this.#kernel.bytes(this.#piece, piece.length).set(piece);
          this.#check(number, files.take(number, this.#piece, piece.length), path);
        }
      }
      this.#check(number, files.finish(number), path);
    } catch (error) {
      // Whoever sends the data should not wait for ever.
      reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      this.#close(number);
    }
  }
}

/** Reads what `describe` in the kernel has written. */
function readInfos(bytes: Uint8Array<ArrayBuffer>): FolderEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const infos: FolderEntry[] = [];
  for (let at = 0; at < bytes.length; ) {
    const [mode, uid, gid, targetMode] = [0, 4, 8, 12].map((offset) => view.getUint32(at + offset, true));
    const [size, modified, ino] = [16, 24, 32].map((offset) => view.getFloat64(at + offset, true));
    const [nameLength, targetLength] = [40, 44].map((offset) => view.getUint32(at + offset, true));
    const text = (start: number, length: number) => decoder.decode(bytes.subarray(start, start + length));
    const name = text(at + 48, nameLength);
    const target = (mode & 0o170000) === LINK ? text(at + 48 + nameLength, targetLength) : null;
    infos.push({ name, mode, uid, gid, size, modified, ino, target, targetMode: targetMode || null });
    at += Math.ceil((48 + nameLength + targetLength) / 8) * 8;
  }
  return infos;
}

function readPaths(bytes: Uint8Array<ArrayBuffer>): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const paths: string[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = view.getUint32(at, true);
    paths.push(decoder.decode(bytes.subarray(at + 4, at + 4 + length)));
    at += Math.ceil((4 + length) / 4) * 4;
  }
  return paths;
}

function readChanges(bytes: Uint8Array<ArrayBuffer>): FileChange[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const changes: FileChange[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = view.getUint32(at + 4, true);
    changes.push({ kind: CHANGES[view.getUint32(at, true)], path: decoder.decode(bytes.subarray(at + 8, at + 8 + length)) });
    at += Math.ceil((8 + length) / 4) * 4;
  }
  return changes;
}

platform.parent.listen(async (start: FilesStart) => {
  const { parent } = platform;
  // Somebody already asks for files.
  const early: unknown[] = [];
  parent.listen((message) => void early.push(message));
  try {
    const shared = await patiently(createSharedMemory, platform.freeMemories);
    const { methods } = new FilesWorker(start, shared);
    serve({
      ...parent,
      listen: (handler) => {
        parent.listen(handler);
        for (const message of early.splice(0)) handler(message);
      },
    }, methods);
    tell(platform.parent, 'ready', null);
  } catch (error) {
    tell(platform.parent, 'panic', troubleOf(error as Error));
  }
});
