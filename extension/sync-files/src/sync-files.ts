// The files of a container for code that cannot wait for a promise. The thread stands still until the answer comes,
// so this works in workers only.

import { FileProblem } from './problems.ts';
import { ANSWERED, ASKED, HEADER, LENGTH, NOTHING_YET, STATE, type Entry, type Numbered, type Question, type Seat } from './protocol.ts';

/** After this long, something must be broken. In milliseconds. */
const PATIENCE = 30_000;
/** Linux gives up after this many links, too. */
const MAX_LINKS = 40;

const decoder = new TextDecoder();

export interface Found {
  /** Where it is, without any link on the way. */
  path: string;
  entry: Entry;
}

/** A folder in which something has changed, or can have changed, and what was in it. */
export interface Change {
  folder: string;
  before: ReadonlyMap<string, Entry>;
}

export class SyncFiles {
  readonly #seat: Seat;
  readonly #patience: number;
  readonly #numbers: Int32Array;
  readonly #news: Int32Array;
  /** The number of the last news that this thread has read. */
  #known: number;
  #questions = 0;
  readonly #folders = new Map<string, ReadonlyMap<string, Entry>>();
  readonly #listeners = new Set<(changes: Change[]) => void>();

  /** `patience` is how long a question may take, in milliseconds. */
  constructor(seat: Seat, { patience = PATIENCE }: { patience?: number } = {}) {
    this.#seat = seat;
    this.#patience = patience;
    this.#numbers = new Int32Array(seat.answers, 0, HEADER / 4);
    this.#news = new Int32Array(seat.news);
    this.#known = Atomics.load(this.#news, 0);
    // Whoever does not ask for anything also gets the news.
    seat.questions.onmessage = () => this.update();
  }

  /** Finds a file, or what a link leads to. With `follow` false, it finds the link itself. */
  find(path: string, { follow = true }: { follow?: boolean } = {}): Found {
    this.update();
    return this.#resolve(path, follow);
  }

  /** Every `(folder, name)` lookup that resolving `path` depends on, including links and up to ENOENT/ENOTDIR/ELOOP. */
  stepsOf(path: string): { steps: [string, string][]; folder?: string; failed?: boolean } {
    this.update();
    const steps: [string, string][] = [];
    try {
      const found = this.#resolve(path, true, steps);
      if (found.entry.type === 'directory') {
        this.#folder(found.path);
        return { steps, folder: found.path };
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') return { steps, failed: true };
      // Missing or broken paths still depend on every lookup up to the failure.
    }
    return { steps };
  }

  #resolve(path: string, follow: boolean, steps?: [string, string][]): Found {
    let names = namesIn(path);
    const way: string[] = [];
    let entry = root;
    for (let links = 0; names.length > 0; ) {
      const name = names.shift()!;
      if (name === '..') {
        way.pop();
        entry = root;
        continue;
      }
      if (entry.type !== 'directory') throw new FileProblem('ENOTDIR', path);
      const dir = `/${way.join('/')}`;
      steps?.push([dir, name]);
      const next = this.#folder(dir).get(name);
      if (!next) throw new FileProblem('ENOENT', path);
      if (next.type === 'symlink' && (follow || names.length > 0)) {
        if (++links > MAX_LINKS) throw new FileProblem('ELOOP', path);
        const target = next.target ?? '';
        if (target.startsWith('/')) way.length = 0;
        names = [...namesIn(target), ...names];
        entry = root;
        continue;
      }
      way.push(name);
      entry = next;
    }
    return { path: `/${way.join('/')}`, entry };
  }

  /** What is in a folder. */
  list(path: string): Iterable<Entry> {
    const { path: folder, entry } = this.find(path);
    if (entry.type !== 'directory') throw new FileProblem('ENOTDIR', path);
    return this.#folder(folder).values();
  }

  read(path: string): Uint8Array {
    const { path: file, entry } = this.find(path);
    if (entry.type === 'directory') throw new FileProblem('EISDIR', path);
    return this.#ask({ ask: 'read', path: file });
  }

  /** Creates the file, or replaces what is in it. */
  write(path: string, data: Uint8Array): void {
    let file: string;
    try {
      file = this.find(path).path;
    } catch {
      file = this.#place(path);
    }
    this.#change({ ask: 'write', path: file, data });
  }

  /** Also creates the folders above it. */
  createFolder(path: string): void {
    this.#change({ ask: 'createFolder', path });
  }

  move(path: string, to: string): void {
    this.#change({ ask: 'move', path: this.#place(path), to: this.#place(to) });
  }

  /** A folder goes with everything in it, and a link without what it leads to. */
  remove(path: string): void {
    this.#change({ ask: 'remove', path: this.find(path, { follow: false }).path });
  }

  /** Tells about folders that this thread has looked into. The listener runs in the middle of other questions, so it must not ask any. */
  onChange(listener: (changes: Change[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Reads the news, if there are any. Everything that asks for a file does this first. */
  update(): void {
    if (Atomics.load(this.#news, 0) === this.#known) return;
    const { number, paths } = this.#askJson<{ number: number; paths: string[] | null }>({ ask: 'news', since: this.#known });
    this.#known = number;
    const changes = [...(paths ?? this.#folders.keys())].flatMap((folder) => {
      const before = this.#folders.get(folder);
      this.#folders.delete(folder);
      return before ? { folder, before } : [];
    });
    for (const listener of this.#listeners) listener(changes);
  }

  /** Where something is or would be, whatever is there. */
  #place(path: string): string {
    const names = namesIn(path);
    const name = names.pop() ?? '';
    const { path: folder } = this.find(names.join('/'));
    return `${folder === '/' ? '' : folder}/${name}`;
  }

  #folder(path: string): ReadonlyMap<string, Entry> {
    let folder = this.#folders.get(path);
    if (!folder) {
      folder = new Map(this.#askJson<Entry[]>({ ask: 'list', path }).map((entry) => [entry.name, entry]));
      this.#folders.set(path, folder);
    }
    return folder;
  }

  #change(question: Question): void {
    try {
      this.#ask(question);
    } finally {
      // The news about this come later than the next question.
      const changes = [...this.#folders].map(([folder, before]) => ({ folder, before }));
      this.#folders.clear();
      for (const listener of this.#listeners) listener(changes);
    }
  }

  #askJson<T>(question: Question): T {
    return JSON.parse(decoder.decode(this.#ask(question)));
  }

  #ask(question: Question): Uint8Array {
    const first = this.#exchange(question);
    const length = this.#numbers[LENGTH]!;
    if (first.length === length) return first;
    const all = new Uint8Array(length);
    all.set(first);
    for (let from = first.length; from < length; ) {
      const piece = this.#exchange({ ask: 'rest', from });
      all.set(piece, from);
      from += piece.length;
    }
    return all;
  }

  /** Returns what fits into the memory. */
  #exchange(question: Question): Uint8Array {
    const { questions, answers } = this.#seat;
    const number = ++this.#questions;
    Atomics.store(this.#numbers, ASKED, number);
    Atomics.store(this.#numbers, STATE, NOTHING_YET);
    questions.postMessage({ ...question, number } satisfies Numbered);
    const path = 'path' in question ? question.path : '/';
    if (Atomics.wait(this.#numbers, STATE, NOTHING_YET, this.#patience) === 'timed-out') throw new FileProblem('EIO', path, 'The container does not answer');
    const from = question.ask === 'rest' ? question.from : 0;
    // Decoders do not take shared memory, so this has to be a copy.
    const bytes = new Uint8Array(answers, HEADER, Math.min(this.#numbers[LENGTH]! - from, answers.byteLength - HEADER)).slice();
    if (this.#numbers[STATE] === ANSWERED) return bytes;
    const problem = JSON.parse(decoder.decode(bytes)) as FileProblem;
    throw new FileProblem(problem.code, problem.path, problem.message);
  }
}

const root: Entry = { name: '', type: 'directory', size: 0, mode: 0o755, user: 0, group: 0, modified: 0 };

const namesIn = (path: string) => path.split('/').filter((name) => name && name !== '.');
