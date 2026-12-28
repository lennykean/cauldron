// A folder on this PC, as the browser gives it to a page: chosen in a dialog, or dropped. The browser
// says neither which files are programs nor that there are links, but Git knows both.

import { LINK, PROGRAM, readGitIndex, REPOSITORY } from './git-index.ts';
import { IgnoreFile } from './ignore.ts';

export interface PcFile {
  name: string;
  /** The browser only looks at the file now. */
  open(): Promise<File>;
}

export interface PcFolder {
  name: string;
  list(): Promise<(PcFile | PcFolder)[]>;
}

const isFolder = (entry: PcFile | PcFolder): entry is PcFolder => 'list' in entry;

/**
 * What somebody has chosen with `<input type="file" webkitdirectory>`. Undefined for an empty folder.
 *
 * Chromium goes into each folder once, also through links, and then leaves out what it has found
 * through a link. So a folder can be missing here if a link leads to it, as with npm's workspaces.
 */
export function chosenFolder(files: Iterable<File>): PcFolder | undefined {
  interface Listed extends PcFolder {
    readonly files: PcFile[];
    readonly folders: Map<string, Listed>;
  }
  const create = (name: string): Listed => {
    const [files, folders]: [PcFile[], Map<string, Listed>] = [[], new Map()];
    return { name, files, folders, list: async () => [...folders.values(), ...files] };
  };
  const top = create('');
  for (const file of files) {
    let folder = top;
    for (const name of file.webkitRelativePath.split('/').slice(0, -1)) {
      let next = folder.folders.get(name);
      if (!next) folder.folders.set(name, (next = create(name)));
      folder = next;
    }
    folder.files.push({ name: file.name, open: async () => file });
  }
  return top.folders.values().next().value;
}

/** What somebody has dropped. The browser only tells it during the event `drop`. Undefined if it is not one folder. */
export function droppedFolder(items: Iterable<DataTransferItem>): PcFolder | undefined {
  const [entry, ...others] = [...items].flatMap((item) => item.webkitGetAsEntry() ?? []);
  return entry?.isDirectory && others.length === 0 ? fromEntry(entry as FileSystemDirectoryEntry) : undefined;
}

function fromEntry(entry: FileSystemDirectoryEntry): PcFolder;
function fromEntry(entry: FileSystemEntry): PcFile | PcFolder;
function fromEntry(entry: FileSystemEntry): PcFile | PcFolder {
  const { name } = entry;
  if (!entry.isDirectory) return { name, open: () => new Promise((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) };
  return {
    name,
    async list() {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const all: FileSystemEntry[] = [];
      // It gives them in portions, and an empty one at the end.
      for (;;) {
        const some = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (some.length === 0) return all.map((each) => fromEntry(each));
        all.push(...some);
      }
    },
  };
}

export interface Item {
  /** From the folder: `src/main.ts`. */
  path: string;
  /** Undefined for a folder. */
  file?: File;
  /** The browser names this file, but cannot open it. */
  isUnreadable?: true;
  /** Undefined if Git does not know the file. */
  isProgram?: boolean;
}

export interface Contents {
  name: string;
  /** Each folder comes before what is in it. */
  items: Item[];
  files: number;
  bytes: number;
  /** What stays on the PC. */
  left: Left[];
  /** Folders of which nothing is there, although Git knows files in them. See `chosenFolder`. */
  missing: { path: string; files: number }[];
  /** The folder has a repository, but it is somewhere else on the PC, as with `git worktree`. */
  isWorktree: boolean;
}

export interface Left {
  path: string;
  isFolder: boolean;
  /**
   * - `ignored`: a `.gitignore` names it.
   * - `forThisPc`: it has programs for the system of this PC, such as `node_modules`.
   */
  reason: 'ignored' | 'forThisPc';
}

/** How many files and folders the browser looks at at the same time. */
const PARALLEL = 32;

/** An ignored file up to this size comes along, because apps need some of them, such as `.env`. */
const SMALL = 256 * 1024;

/**
 * Decides what belongs into a copy: what Git knows, and otherwise everything that no `.gitignore`
 * names. `onFound` hears how many files there are so far, and how large they are.
 */
export async function contentsOf(folder: PcFolder, { signal, onFound }: { signal?: AbortSignal; onFound?(files: number, bytes: number): void } = {}): Promise<Contents> {
  const limit = limiter(PARALLEL);
  const top = await folder.list();
  const git = top.find(({ name }) => name === '.git');
  const { index, tracked, folders, exclude } = await whatGitKnows(git && isFolder(git) ? git : undefined);
  const breathe = breather();
  const left: Left[] = [];
  let [files, bytes] = [0, 0];

  /** `isGit` is for what is inside of `.git`. No rules hold there. */
  const lookAt = async (entry: PcFile | PcFolder, path: string, rules: Rules, isGit: boolean): Promise<Item[]> => {
    const leave = (reason: Left['reason']) => void left.push({ path, isFolder: isFolder(entry), reason });
    if (isFolder(entry)) {
      const isKnown = isGit || folders.has(path);
      if (!isKnown && entry.name === 'node_modules') return leave('forThisPc'), [];
      if (!isKnown && isIgnored(rules, path, true)) return leave('ignored'), [];
      const entries = await limit(() => entry.list());
      // What Python calls a virtual environment. It can have any name.
      if (!isKnown && entries.some(({ name }) => name === 'pyvenv.cfg')) return leave('forThisPc'), [];
      return [{ path }, ...(await lookInto(entries, `${path}/`, rules, isGit || entry === git))];
    }
    if (entry.name === '.DS_Store') return [];
    // Whoever works in the folder changes the index all the time, and then the browser does not give it out any more.
    const file = path === '.git/index' && index ? index : await limit(() => entry.open()).catch(() => undefined);
    const mode = tracked.get(path);
    // A link can lead nowhere. Below, Git's own links get a file in their place.
    if (!file) return mode === LINK ? [] : [{ path, isUnreadable: true }];
    if (!isGit && mode === undefined && isIgnored(rules, path, false) && file.size > SMALL) return leave('ignored'), [];
    // The browser looks at the file only when somebody asks for its size.
    onFound?.(++files, (bytes += file.size));
    await breathe();
    return [{ path, file, ...(mode !== undefined && { isProgram: mode === PROGRAM }) }];
  };

  const lookInto = async (entries: (PcFile | PcFolder)[], path: string, rules: Rules, isGit: boolean): Promise<Item[]> => {
    signal?.throwIfAborted();
    const own = isGit ? undefined : entries.find((entry): entry is PcFile => entry.name === '.gitignore' && !isFolder(entry));
    const text = await (own && limit(async () => (await own.open()).text()).catch(() => undefined));
    const all = text === undefined ? rules : [{ file: new IgnoreFile(text), from: path.length }, ...rules];
    const items = await Promise.all(entries.toSorted(byName).map((entry) => lookAt(entry, path + entry.name, all, isGit)));
    return items.flat();
  };

  const items = await lookInto(top, '', exclude, false);
  signal?.throwIfAborted();
  const there = new Set(items.map(({ path }) => path));
  // A dialog does not give empty folders. Without these two, Git sees no repository.
  if (git && isFolder(git)) items.push(...['.git/objects', '.git/refs'].filter((path) => !there.has(path)).map((path) => ({ path })));
  // An empty file in the place of a link lets the other side see that Git should put it there.
  const links = [...tracked].filter(([path, mode]) => mode === LINK && !there.has(path));
  for (const [path] of links) items.push(...foldersOf(path).filter((folder) => !there.has(folder) && there.add(folder)).map((folder) => ({ path: folder })), { path, file: new File([], path) });
  const missing = new Map<string, number>();
  for (const [path, mode] of tracked) {
    const folder = mode === LINK || mode === REPOSITORY || there.has(path) ? undefined : foldersOf(path).find((above) => !there.has(above));
    if (folder) missing.set(folder, (missing.get(folder) ?? 0) + 1);
  }
  return {
    name: folder.name,
    items,
    files,
    bytes,
    left: left.sort((a, b) => (a.path < b.path ? -1 : 1)),
    missing: [...missing].map(([path, files]) => ({ path, files })),
    isWorktree: !!git && !isFolder(git),
  };
}

/** `a/b/c` is in `a` and `a/b`. */
const foldersOf = (path: string): string[] => path.split('/').slice(0, -1).map((_, i, names) => names.slice(0, i + 1).join('/'));

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);

/** The one from the innermost folder comes first. `from` is where paths in its folder begin. */
type Rules = { file: IgnoreFile; from: number }[];

function isIgnored(rules: Rules, path: string, isFolder: boolean): boolean {
  for (const { file, from } of rules) {
    const says = file.ignores(path.slice(from), isFolder);
    if (says !== undefined) return says;
  }
  return false;
}

/** The modes of the files in the repository, the folders they are in, and what `.git/info/exclude` says. */
async function whatGitKnows(git: PcFolder | undefined): Promise<{ index?: File; tracked: ReadonlyMap<string, number>; folders: ReadonlySet<string>; exclude: Rules }> {
  const read = async (...path: string[]): Promise<File | undefined> => {
    let entry: PcFile | PcFolder | undefined = git;
    for (const name of path) entry = entry && isFolder(entry) ? (await entry.list()).find((each) => each.name === name) : undefined;
    return entry && !isFolder(entry) ? entry.open() : undefined;
  };
  const [index, exclude] = await Promise.all([read('index'), read('info', 'exclude')]);
  const data = new Uint8Array((await index?.arrayBuffer()) ?? []);
  const tracked = readGitIndex(data) ?? new Map<string, number>();
  return {
    index: index && new File([data], index.name, { lastModified: index.lastModified }),
    tracked,
    folders: new Set([...tracked.keys()].flatMap(foldersOf)),
    exclude: exclude ? [{ file: new IgnoreFile(await exclude.text()), from: 0 }] : [],
  };
}

/** Lets the page draw and hear people, if it has not for a moment. Timers would be slow in a tab that nobody sees. */
function breather(): () => Promise<void> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < 10) return;
    await (globalThis.scheduler ? scheduler.yield() : new Promise((resolve) => setTimeout(resolve)));
    last = performance.now();
  };
}

/** Runs at most so many at the same time. */
function limiter(most: number): <T>(action: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (action) => {
    if (running >= most) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await action();
    } finally {
      const next = waiting.shift();
      // The place goes on to the next one.
      if (next) next();
      else running--;
    }
  };
}
