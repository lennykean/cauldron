// Tells which files have changed, for `fs.watch`.
//
// The engine only says in which folders something has changed. The names come from comparing what this thread knew
// about such a folder with what is there now. Nobody hears about a folder that this thread has never looked into:
// nobody can be wrong about it either.

import type { Entry } from './protocol.ts';
import type { SyncFiles } from './sync-files.ts';

/** `rename` as in Node: something has come or gone. */
export type EventName = 'rename' | 'change';
export type Listener = (event: EventName, path: string) => void;

interface RecursiveWatcher {
  folder: string;
  listener: Listener;
}

interface PathPoll {
  path: string;
  steps: [string, string][];
  folder?: string;
  look: () => void;
  active: boolean;
}

/** How long to wait before retrying after a transient error (anything other than ENOENT/ENOTDIR). */
const RETRY_DELAY = 1000;

export class Watching {
  readonly #files: SyncFiles;
  /** Non-recursive folder watchers, indexed by canonical folder path. */
  readonly #folders = new Map<string, Set<Listener>>();
  /** Single-entry watchers (files, symlinks, or watched folders themselves), indexed by parent folder and entry name. */
  readonly #entries = new Map<string, Map<string, Set<Listener>>>();
  /** Recursive folder watchers. */
  readonly #recursive = new Set<RecursiveWatcher>();
  /** Unscoped polls (run after any change). */
  readonly #polls = new Set<() => void>();
  /** Path-scoped polls, indexed by every `(folder, name)` lookup that resolving `path` traverses (links included). */
  readonly #pathPolls = new Map<string, Map<string, Set<PathPoll>>>();
  /** Path-scoped polls whose resolved target is a directory, indexed by that directory. */
  readonly #dirPolls = new Map<string, Set<PathPoll>>();
  /** Strict ancestors of watched entry folders, so deleting a parent directory wakes watchers beneath it. */
  readonly #ancestors = new Map<string, number>();
  /** What was in the folders that have changed since the last comparison. */
  readonly #before = new Map<string, ReadonlyMap<string, Entry>>();
  /** Scoped polls woken since the last turn. */
  readonly #wokenPolls = new Set<PathPoll>();
  /** Scoped polls whose path could not be resolved because of a transient error, waiting to retry. */
  readonly #retryPolls = new Set<PathPoll>();
  #retryTimer?: ReturnType<typeof setTimeout>;
  #isPlanned = false;

  constructor(files: SyncFiles) {
    this.#files = files;
    files.onChange((changes) => {
      for (const { folder, before } of changes) {
        if (!this.#before.has(folder) && this.#needsCompare(folder)) this.#before.set(folder, before);
        const dirPolls = this.#dirPolls.get(folder);
        if (dirPolls) for (const poll of dirPolls) this.#wokenPolls.add(poll);
      }
      if (this.#before.size > 0 || this.#wokenPolls.size > 0 || this.#retryPolls.size > 0 || this.#polls.size > 0) this.#plan();
    });
  }

  /** Watches what is in a folder, and with `recursive` also what is below. Throws if there is no such folder. */
  folder(path: string, { recursive = false }: { recursive?: boolean }, listener: Listener): () => void {
    // The changes are compared with this.
    const { path: folder } = this.#files.find(path);
    this.#files.list(folder);
    if (recursive) {
      const watcher: RecursiveWatcher = { folder, listener };
      this.#recursive.add(watcher);
      return () => this.#recursive.delete(watcher);
    }
    let set = this.#folders.get(folder);
    if (!set) this.#folders.set(folder, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#folders.delete(folder);
    };
  }

  /** Watches one entry (file, link, or folder itself) through its parent folder. Throws if it does not exist. */
  entry(path: string, listener: Listener): () => void {
    const real = this.#files.find(path).path;
    if (real === '/') return () => {};
    const [parent, name] = splitPath(real);
    this.#files.list(parent);
    let names = this.#entries.get(parent);
    if (!names) {
      this.#entries.set(parent, (names = new Map()));
      this.#countAncestors(parent, 1);
    }
    let set = names.get(name);
    if (!set) names.set(name, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) names.delete(name);
      if (names.size === 0) {
        this.#entries.delete(parent);
        this.#countAncestors(parent, -1);
      }
    };
  }

  /** Looks again when any folder or link on `path` changes, or after any change if no `path` is given. */
  poll(look: () => void, path?: string): () => void {
    if (!path) {
      this.#polls.add(look);
      return () => this.#polls.delete(look);
    }
    const poll: PathPoll = { path, steps: [], look, active: true };
    if (!this.#reanchor(poll)) {
      this.#retryPolls.add(poll);
      this.#retryLater();
    }
    return () => {
      poll.active = false;
      this.#wokenPolls.delete(poll);
      this.#retryPolls.delete(poll);
      this.#detachPoll(poll);
      if (this.#before.size === 0 && this.#retryPolls.size === 0) this.#clearRetry();
    };
  }

  #needsCompare(folder: string): boolean {
    if (this.#folders.has(folder) || this.#entries.has(folder) || this.#pathPolls.has(folder) || this.#ancestors.has(folder)) return true;
    for (const watcher of this.#recursive) if (covers(watcher.folder, folder)) return true;
    return false;
  }

  /** The news can come in the middle of something, so the listeners wait for a turn of their own. */
  #plan(): void {
    if (this.#isPlanned) return;
    this.#isPlanned = true;
    setTimeout(() => {
      this.#isPlanned = false;
      this.#compare();
      const woken = new Set(this.#wokenPolls);
      this.#wokenPolls.clear();
      for (const poll of this.#retryPolls) woken.add(poll);
      this.#retryPolls.clear();
      for (const poll of woken) {
        if (!poll.active) continue;
        if (!this.#reanchor(poll)) {
          this.#retryPolls.add(poll);
          continue;
        }
        poll.look();
      }
      if (this.#before.size > 0 || this.#retryPolls.size > 0) this.#retryLater();
      else this.#clearRetry();
      for (const look of [...this.#polls]) look();
    }, 0);
  }

  #retryLater(): void {
    if (this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#before.size > 0 || this.#retryPolls.size > 0) this.#plan();
    }, RETRY_DELAY);
    (this.#retryTimer as { unref?(): void }).unref?.();
  }

  #clearRetry(): void {
    if (!this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }

  #compare(): void {
    const changed = [...this.#before];
    this.#before.clear();
    for (const [folder, before] of changed) {
      if (!this.#needsCompare(folder)) continue;
      const now = this.#look(folder);
      if (!now) {
        // Transient error: keep the previous view so later news or the retry timer compares against it.
        this.#before.set(folder, before);
        continue;
      }
      const pollNames = this.#pathPolls.get(folder);
      for (const name of new Set([...before.keys(), ...now.keys()])) {
        const previous = before.get(name);
        const current = now.get(name);
        const event = difference(previous, current);
        if (event) {
          this.#tell(event, folder, name);
          if (event === 'rename' && !current && isContainer(previous)) this.#wakeEntriesBelow(joinPath(folder, name));
        }
        if (event || previous?.mode !== current?.mode) {
          const polls = pollNames?.get(name);
          if (polls) for (const poll of polls) this.#wokenPolls.add(poll);
        }
      }
    }
  }

  #look(folder: string): ReadonlyMap<string, Entry> | undefined {
    try {
      return new Map([...this.#files.list(folder)].map((entry) => [entry.name, entry]));
    } catch (error) {
      // Only ENOENT and ENOTDIR mean the folder is gone; anything else is retried.
      const code = (error as { code?: string } | null)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? new Map() : undefined;
    }
  }

  #tell(event: EventName, folder: string, name: string): void {
    const path = joinPath(folder, name);
    const direct = this.#folders.get(folder);
    if (direct) for (const listener of [...direct]) listener(event, path);
    const entry = this.#entries.get(folder)?.get(name);
    if (entry) for (const listener of [...entry]) listener(event, path);
    if (this.#recursive.size > 0) {
      for (const watcher of [...this.#recursive]) if (covers(watcher.folder, folder)) watcher.listener(event, path);
    }
  }

  /** Wakes entry watchers beneath a directory or link that was removed. */
  #wakeEntriesBelow(prefix: string): void {
    for (const [parent, names] of [...this.#entries]) {
      if (!covers(prefix, parent)) continue;
      for (const [name, listeners] of [...names]) {
        const path = joinPath(parent, name);
        for (const listener of [...listeners]) listener('rename', path);
      }
    }
  }

  /** Recomputes `poll`'s path steps. Returns false if a transient error prevented finding them. */
  #reanchor(poll: PathPoll): boolean {
    let next: { steps: [string, string][]; folder?: string; failed?: boolean };
    try {
      next = this.#files.stepsOf(poll.path);
    } catch {
      return false;
    }
    this.#detachPoll(poll);
    poll.steps = next.steps;
    poll.folder = next.folder;
    this.#attachPoll(poll);
    return !next.failed;
  }

  #attachPoll(poll: PathPoll): void {
    for (const [folder, name] of poll.steps) {
      let names = this.#pathPolls.get(folder);
      if (!names) this.#pathPolls.set(folder, (names = new Map()));
      let set = names.get(name);
      if (!set) names.set(name, (set = new Set()));
      set.add(poll);
    }
    if (poll.folder) {
      let set = this.#dirPolls.get(poll.folder);
      if (!set) this.#dirPolls.set(poll.folder, (set = new Set()));
      set.add(poll);
    }
  }

  #detachPoll(poll: PathPoll): void {
    for (const [folder, name] of poll.steps) {
      const names = this.#pathPolls.get(folder);
      const set = names?.get(name);
      if (!set) continue;
      set.delete(poll);
      if (set.size === 0) names!.delete(name);
      if (names!.size === 0) this.#pathPolls.delete(folder);
    }
    if (poll.folder) {
      const set = this.#dirPolls.get(poll.folder);
      if (set) {
        set.delete(poll);
        if (set.size === 0) this.#dirPolls.delete(poll.folder);
      }
    }
  }

  #countAncestors(folder: string, delta: 1 | -1): void {
    let above = folder;
    while (above !== '/') {
      above = splitPath(above)[0];
      const next = (this.#ancestors.get(above) ?? 0) + delta;
      if (next > 0) this.#ancestors.set(above, next);
      else this.#ancestors.delete(above);
    }
  }
}

const covers = (watched: string, folder: string) => folder === watched || watched === '/' || folder.startsWith(`${watched}/`);
const isContainer = (entry: Entry | undefined) => entry?.type === 'directory' || entry?.type === 'symlink';
const joinPath = (folder: string, name: string) => (folder === '/' ? `/${name}` : `${folder}/${name}`);

function splitPath(path: string): [string, string] {
  const slash = path.lastIndexOf('/');
  return [slash <= 0 ? '/' : path.slice(0, slash), path.slice(slash + 1)];
}

function difference(before: Entry | undefined, now: Entry | undefined): EventName | undefined {
  if (
    !before ||
    !now ||
    before.type !== now.type ||
    before.target !== now.target ||
    (before.ino !== undefined && now.ino !== undefined && before.ino !== now.ino)
  ) {
    return 'rename';
  }
  // The time of a folder changes with what is in it, and whoever wants to know that watches the folder.
  if (now.type === 'directory') return undefined;
  return before.modified !== now.modified || before.size !== now.size || before.mode !== now.mode ? 'change' : undefined;
}
