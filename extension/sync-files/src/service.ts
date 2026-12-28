// Reads the files of one container for other threads, which wait for the answers.
//
// It remembers what is in the folders. The engine says when something changes, so what it remembers is right.

import { ApiError, type CauldronClient, type FileEntry, type FilePlace } from '@cauldron/api-client';
import { Packs } from './packs.ts';
import { FileProblem } from './problems.ts';
import { ANSWERED, ASKED, FAILED, HEADER, LENGTH, STATE, type Entry, type EntryType, type Numbered, type Question, type Seat } from './protocol.ts';

/** How many news to keep for threads that have not asked for a while. */
const KEPT_NEWS = 500;
const RETRY_AFTER = 1000;
/** How many directory listings may be prefetched concurrently during a tree walk. */
const PREFETCH = 32;
/** Stop prefetching ahead once this many prefetched folders have not been requested yet. */
const PREFETCH_AHEAD = 64;

const encoder = new TextEncoder();
const types: Partial<Record<FileEntry['type'], EntryType>> = { file: 'file', directory: 'directory', symlink: 'symlink' };

/** The part of the engine's client that is used here. */
export type EngineFiles = Pick<CauldronClient['files'], 'list' | 'read' | 'write' | 'createFolder' | 'move' | 'remove' | 'changes'>;

export class FileService {
  readonly #files: EngineFiles;
  readonly #place: FilePlace;
  readonly #folders = new Map<string, Promise<Uint8Array>>();
  /** Subdirectory names of recently listed folders, for pipelining sequential tree walks. */
  readonly #subdirs = new Map<string, string[]>();
  readonly #seenChild = new Map<string, string>();
  readonly #walked = new Set<string>();
  readonly #deepWalked = new Set<string>();
  readonly #queued = new Set<string>();
  readonly #prefetchQueue: string[] = [];
  /** Remaining speculative prefetches allowed for the current walk before another caller request arrives. */
  #prefetchBudget = 0;
  #prefetchInFlight = 0;
  #generation = 0;
  readonly #news: Int32Array;
  /** The last ones, up to the number in `#news`. */
  readonly #told: (readonly string[] | null)[] = [];
  readonly #ending = new AbortController();
  readonly #seats = new Set<Seat>();
  readonly packs = new Packs();

  constructor(files: EngineFiles, place: FilePlace, news: SharedArrayBuffer) {
    this.#files = files;
    this.#place = place;
    this.#news = new Int32Array(news);
  }

  /** Resolves when the first news have come. Whatever is read after that is right until there are others. */
  start(): Promise<void> {
    return new Promise((resolve) => void this.#follow(resolve));
  }

  close(): void {
    this.#ending.abort();
    for (const { questions } of this.#seats) questions.close();
  }

  /** From now on, a thread can ask from this seat. */
  serve(seat: Seat): void {
    this.#seats.add(seat);
    // The thread has ended.
    seat.questions.addEventListener('close', () => this.#seats.delete(seat));
    let last = new Uint8Array();
    seat.questions.onmessage = async ({ data }: MessageEvent<Numbered>) => {
      if (data.ask === 'rest') return answer(seat, data, ANSWERED, last, data.from);
      try {
        last = (await this.#answer(data)) as Uint8Array<ArrayBuffer>;
        answer(seat, data, ANSWERED, last);
      } catch (error) {
        const { code, path, message } = asProblem(error, 'path' in data ? data.path : '/');
        answer(seat, data, FAILED, encoder.encode(JSON.stringify({ code, path, message })));
      }
    };
  }

  async #answer(question: Exclude<Question, { ask: 'rest' }>): Promise<Uint8Array> {
    const place = this.#place;
    switch (question.ask) {
      case 'list':
        this.#noteWalk(question.path);
        return this.#list(question.path);
      case 'read':
        return this.packs.read(question.path) ?? this.#files.read(place, question.path);
      case 'news':
        return encoder.encode(JSON.stringify(this.#newsSince(question.since)));
      case 'write':
        await this.#files.write(place, question.path, question.data);
        break;
      case 'createFolder':
        await this.#files.createFolder(place, question.path);
        break;
      case 'move':
        await this.#files.move(place, question.path, question.to);
        break;
      case 'remove':
        await this.#files.remove(place, question.path);
        break;
    }
    // The news about this come later than the next question.
    this.#clearCache();
    return new Uint8Array();
  }

  #list(path: string): Promise<Uint8Array> {
    let list = this.#folders.get(path);
    if (!list) {
      list = this.#entries(path).then((entries) => {
        const subdirs = entries.filter(({ type }) => type === 'directory').map(({ name }) => name);
        if (subdirs.length > 0) this.#subdirs.set(path, subdirs);
        return encoder.encode(JSON.stringify(entries));
      });
      this.#folders.set(path, list);
      list.catch(() => this.#folders.get(path) === list && this.#folders.delete(path));
    }
    return list;
  }

  #noteWalk(path: string): void {
    const wasCached = this.#folders.has(path);
    const split = splitParent(path);
    if (!split) {
      this.#drainPrefetch();
      return;
    }
    const [parent, name] = split;
    const prev = this.#seenChild.get(parent);
    if (prev === undefined) this.#seenChild.set(parent, name);
    else if (prev !== name) this.#walked.add(parent);
    const grandparent = splitParent(parent)?.[0];
    if (grandparent && this.#walked.has(grandparent) && !this.#deepWalked.has(grandparent)) {
      this.#deepWalked.add(grandparent);
      for (const cached of this.#subdirs.keys()) {
        if (isDescendant(grandparent, cached)) {
          const children = this.#subdirs.get(cached);
          if (children) this.#enqueueFront(children.map((child) => joinChild(cached, child)));
        }
      }
    }
    const deep = this.#isUnderDeepWalk(path);
    const walking = this.#walked.has(parent) || deep;
    if (walking) {
      this.#prefetchBudget = wasCached ? Math.min(PREFETCH_AHEAD, this.#prefetchBudget + 1) : PREFETCH_AHEAD;
      const siblings = this.#subdirs.get(parent);
      const at = siblings ? siblings.indexOf(name) : -1;
      if (siblings && at >= 0) {
        const next: string[] = [];
        for (let i = at + 1; i < siblings.length && next.length < PREFETCH; i++) {
          const sibling = joinChild(parent, siblings[i]!);
          if (!this.#folders.has(sibling) && !this.#queued.has(sibling)) next.push(sibling);
        }
        if (wasCached) this.#enqueueBack(next);
        else this.#enqueueFront(next);
      }
    }
    if (deep) {
      const children = this.#subdirs.get(path);
      if (children) this.#enqueueFront(children.map((child) => joinChild(path, child)));
    }
    this.#drainPrefetch();
  }

  #isUnderDeepWalk(path: string): boolean {
    if (this.#deepWalked.size === 0) return false;
    for (const root of this.#deepWalked) if (isDescendant(root, path)) return true;
    return false;
  }

  #enqueueFront(paths: string[]): void {
    for (let i = paths.length - 1; i >= 0; i--) {
      const path = paths[i]!;
      if (this.#folders.has(path) || this.#queued.has(path)) continue;
      this.#queued.add(path);
      this.#prefetchQueue.unshift(path);
    }
    this.#trimQueue();
  }

  #enqueueBack(paths: string[]): void {
    for (const path of paths) {
      if (this.#folders.has(path) || this.#queued.has(path)) continue;
      this.#queued.add(path);
      this.#prefetchQueue.push(path);
    }
    this.#trimQueue();
  }

  #trimQueue(): void {
    const limit = PREFETCH_AHEAD * 2;
    while (this.#prefetchQueue.length > limit) this.#queued.delete(this.#prefetchQueue.pop()!);
  }

  #drainPrefetch(): void {
    while (this.#prefetchInFlight < PREFETCH && this.#prefetchBudget > 0 && this.#prefetchQueue.length > 0) {
      const next = this.#prefetchQueue.shift()!;
      this.#queued.delete(next);
      if (this.#folders.has(next)) continue;
      this.#prefetchBudget--;
      this.#prefetchInFlight++;
      const generation = this.#generation;
      void this.#list(next)
        .then(() => {
          if (generation !== this.#generation || !this.#isUnderDeepWalk(next)) return;
          const children = this.#subdirs.get(next);
          if (children) this.#enqueueFront(children.map((child) => joinChild(next, child)));
        }, () => {})
        .finally(() => {
          this.#prefetchInFlight--;
          if (generation === this.#generation) this.#drainPrefetch();
        });
    }
  }

  #clearCache(): void {
    this.#generation++;
    this.#folders.clear();
    this.#subdirs.clear();
    this.#seenChild.clear();
    this.#walked.clear();
    this.#deepWalked.clear();
    this.#prefetchBudget = 0;
    this.#queued.clear();
    this.#prefetchQueue.length = 0;
  }

  async #entries(path: string): Promise<Entry[]> {
    const packed = this.packs.list(path);
    const entries = this.#files.list(this.#place, path).then((entries) => entries.map(toEntry));
    if (packed.length === 0) return entries;
    // The container does not have the folders of a pack, except for those on the way to them.
    const real = await entries.catch(() => []);
    return [...real.filter(({ name }) => !packed.some((entry) => entry.name === name)), ...packed];
  }

  async #follow(onFirst: () => void): Promise<void> {
    const { signal } = this.#ending;
    while (!signal.aborted) {
      try {
        let isFirst = true;
        for await (const { paths } of await this.#files.changes(this.#place, { signal })) {
          // Something can have happened before the first line.
          this.#tell(isFirst ? null : paths);
          isFirst = false;
          onFirst();
        }
      } catch {
        // The container is gone, or the machine has gone back to an earlier moment. The next try finds out.
      }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  #tell(paths: string[] | null): void {
    if (paths) {
      for (const path of paths) {
        this.#folders.delete(path);
        this.#subdirs.delete(path);
        this.#seenChild.delete(path);
        this.#walked.delete(path);
        this.#deepWalked.delete(path);
      }
    } else {
      this.#clearCache();
    }
    this.#told.push(paths);
    if (this.#told.length > KEPT_NEWS) this.#told.shift();
    Atomics.add(this.#news, 0, 1);
    for (const { questions } of this.#seats) questions.postMessage('news');
  }

  #newsSince(number: number): { number: number; paths: string[] | null } {
    const now = Atomics.load(this.#news, 0);
    const missed = now - number;
    const news = missed > this.#told.length ? [null] : this.#told.slice(this.#told.length - missed);
    return { number: now, paths: news.includes(null) ? null : [...new Set((news as string[][]).flat())] };
  }
}

function answer({ answers }: Seat, { number }: Numbered, state: number, bytes: Uint8Array, from = 0): void {
  const numbers = new Int32Array(answers, 0, HEADER / 4);
  // The thread has lost its patience, and asks something else by now.
  if (Atomics.load(numbers, ASKED) !== number) return;
  new Uint8Array(answers, HEADER).set(bytes.subarray(from, from + answers.byteLength - HEADER));
  numbers[LENGTH] = bytes.length;
  Atomics.store(numbers, STATE, state);
  Atomics.notify(numbers, STATE);
}

const toEntry = ({ name, type, size, mode, user, group, modified, ino, target }: FileEntry): Entry => ({
  name,
  type: types[type] ?? 'other',
  size,
  mode,
  user,
  group,
  modified,
  ...(ino !== undefined && { ino }),
  target,
});

function splitParent(path: string): [string, string] | undefined {
  if (path === '/') return undefined;
  const slash = path.lastIndexOf('/');
  if (slash < 0) return undefined;
  return [slash === 0 ? '/' : path.slice(0, slash), path.slice(slash + 1)];
}

const joinChild = (parent: string, name: string) => (parent === '/' ? `/${name}` : `${parent}/${name}`);
const isDescendant = (root: string, path: string) => (root === '/' ? path !== '/' : path.startsWith(`${root}/`));

function asProblem(error: unknown, path: string): FileProblem {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof ApiError)) return new FileProblem('EIO', path, message);
  // The answer to an upload has no status.
  if (error.status === 404 || /^There is no /.test(message)) return new FileProblem('ENOENT', path);
  if (error.status === 403) return new FileProblem('EACCES', path);
  if (error.status === 409) return new FileProblem(/is a folder$/.test(message) ? 'EISDIR' : 'ENOTDIR', path);
  return new FileProblem('EIO', path, message);
}
