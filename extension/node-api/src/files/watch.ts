// `fs.watch` and `fs.watchFile`. They need a host that can answer at once, and hear nothing without one.

import { EventEmitter } from 'events';
import path from 'path';
import { getHost } from '../host.ts';
import { realpathSync, statSync } from './sync.ts';
import { pathOf, Stats, type PathLike } from './types.ts';

export class FSWatcher extends EventEmitter {
  #stops: (() => void)[] = [];

  /** Adds something that has to end with this watcher. */
  own(stop: (() => void) | undefined): void {
    if (stop) this.#stops.push(stop);
  }
  close(): void {
    for (const stop of this.#stops.splice(0)) stop();
    queueMicrotask(() => this.emit('close'));
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

type WatchListener = (event: 'rename' | 'change', name: string) => void;

export function watch(file: PathLike, ...rest: unknown[]): FSWatcher {
  const listener = rest.find((arg) => typeof arg === 'function') as WatchListener | undefined;
  const { recursive = false, signal } = (rest.find((arg) => arg && typeof arg === 'object') ?? {}) as { recursive?: boolean; signal?: AbortSignal };
  const watcher = new FSWatcher();
  if (listener) watcher.on('change', listener);
  signal?.addEventListener('abort', () => watcher.close(), { once: true });
  const { filesSync } = getHost();
  if (!filesSync) return watcher;

  const name = pathOf(file);
  const isFolder = statSync(name)!.isDirectory();
  const real = realpathSync(name);
  if (isFolder) {
    // The changes come with the paths of the files themselves.
    watcher.own(filesSync.watch(real, recursive, (event, changed) => watcher.emit('change', event, path.relative(real, changed))));
    if (real !== '/') {
      if (filesSync.watchEntry) {
        watcher.own(filesSync.watchEntry(real, (event) => {
          if (event === 'rename' && !statSync(real, { throwIfNoEntry: false })) watcher.emit('change', 'rename', path.basename(name));
        }));
      } else {
        watcher.own(filesSync.poll(whenChanged(name, (now) => {
          if (!now.isFile() && !now.isDirectory()) watcher.emit('change', 'rename', path.basename(name));
        }), real));
      }
    }
  } else if (filesSync.watchEntry) {
    watcher.own(filesSync.watchEntry(real, (event) => watcher.emit('change', event, path.basename(name))));
  } else {
    watcher.own(filesSync.poll(whenChanged(name, (now, before) => {
      if (!now.isFile() && !now.isDirectory()) watcher.emit('change', 'rename', path.basename(name));
      else if (isOther(now, before)) watcher.emit('change', 'change', path.basename(name));
    }), real));
  }
  return watcher;
}

const nothing = new Stats({ type: 'other', size: 0, mode: 0, user: 0, group: 0, modified: 0 });
const isOther = (one: Stats, other: Stats) => one.mtimeMs !== other.mtimeMs || one.size !== other.size || one.mode !== other.mode;

/** Returns a function that looks at a file, and calls `tell` if it is not as before. */
function whenChanged(file: string, tell: (now: Stats, before: Stats) => void): () => void {
  const look = () => {
    try {
      return statSync(file, { throwIfNoEntry: false }) ?? nothing;
    } catch {
      return nothing;
    }
  };
  let before = look();
  return () => {
    const now = look();
    const last = before;
    before = now;
    if (isOther(now, last)) tell(now, last);
  };
}

type StatListener = (now: Stats, before: Stats) => void;

/** One for each path, as in Node. */
const statWatchers = new Map<string, FSWatcher>();

export function watchFile(file: PathLike, ...rest: unknown[]): FSWatcher {
  const name = pathOf(file);
  const listener = rest.find((arg) => typeof arg === 'function') as StatListener;
  let watcher = statWatchers.get(name);
  if (!watcher) {
    const created = (watcher = new FSWatcher());
    created.setMaxListeners(0);
    created.own(getHost().filesSync?.poll(whenChanged(name, (now, before) => created.emit('change', now, before)), name));
    statWatchers.set(name, created);
  }
  return watcher.on('change', listener);
}

export function unwatchFile(file: PathLike, listener?: StatListener): void {
  const name = pathOf(file);
  const watcher = statWatchers.get(name);
  if (listener) watcher?.off('change', listener);
  else watcher?.removeAllListeners('change');
  if (!watcher || watcher.listenerCount('change') > 0) return;
  watcher.close();
  statWatchers.delete(name);
}
