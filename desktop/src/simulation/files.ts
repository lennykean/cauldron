// Files, without a disk.
//
// A tree never changes, only its root is replaced by a new one that shares
// everything else. So a container starts with the tree of its image, a copy of a
// folder costs nothing, and a moment only has to keep the roots.

export interface Attributes {
  mode: number;
  uid: number;
  gid: number;
  /** Milliseconds since 1970. */
  modified: number;
}

export interface FileNode extends Attributes {
  readonly type: 'file';
  readonly size: number;
  /** Null if only the size is known, as for the programs in an image. */
  readonly data: Uint8Array | null;
}

export interface FolderNode extends Attributes {
  readonly type: 'directory';
  readonly entries: ReadonlyMap<string, FileTreeNode>;
}

export interface LinkNode extends Attributes {
  readonly type: 'symlink';
  readonly target: string;
}

export interface SpecialNode extends Attributes {
  readonly type: 'device' | 'pipe' | 'socket';
}

export type FileTreeNode = FileNode | FolderNode | LinkNode | SpecialNode;

const MESSAGES = {
  EACCES: 'Permission denied',
  EBUSY: 'Resource busy',
  EEXIST: 'File exists',
  EISDIR: 'Is a directory',
  ELOOP: 'Symbolic link loop',
  ENOENT: 'No such file or directory',
  ENOTDIR: 'Not a directory',
  ENOTEMPTY: 'Directory not empty',
  EROFS: 'Read-only file system',
};

/** The message is the one that every Linux program prints. */
export class FileError extends Error {
  readonly code: keyof typeof MESSAGES;

  constructor(code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.code = code;
  }
}

const UNKNOWN = new TextEncoder().encode('(The stand-in for the machine only knows the size of this file.)\n');

export function folder(entries: Iterable<[string, FileTreeNode]> = [], attributes: Partial<Attributes> = {}): FolderNode {
  return { type: 'directory', entries: new Map(entries), mode: 0o755, uid: 0, gid: 0, modified: 0, ...attributes };
}

export function file(data: Uint8Array | string, attributes: Partial<Attributes> = {}): FileNode {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return { type: 'file', data: bytes, size: bytes.length, mode: 0o644, uid: 0, gid: 0, modified: 0, ...attributes };
}

export function link(target: string, attributes: Partial<Attributes> = {}): LinkNode {
  return { type: 'symlink', target, mode: 0o777, uid: 0, gid: 0, modified: 0, ...attributes };
}

export const contentsOf = (node: FileNode): Uint8Array => node.data ?? UNKNOWN;

export function sizeOf(node: FileTreeNode, except?: FileTreeNode | null): number {
  if (node === except) return 0;
  if (node.type === 'file') return node.size;
  if (node.type !== 'directory') return 0;
  let size = 0;
  for (const [name, entry] of node.entries) size += sizeOf(entry, except?.type === 'directory' ? except.entries.get(name) : null);
  return size;
}

/** Splits a path, and removes `.` and `..`. */
export function split(path: string): string[] {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts;
}

/** An absolute path, seen from a folder. */
export const absolute = (folder: string, path: string) => (path.startsWith('/') ? path : `${folder}/${path}`);

/** One tree: the writable layer of a container on top of its image, or a volume. */
export class Tree {
  #root: FileTreeNode;
  readonly #watchers = new Set<() => void>();

  constructor(root: FileTreeNode = folder()) {
    this.#root = root;
  }

  get root(): FileTreeNode {
    return this.#root;
  }

  set root(root: FileTreeNode) {
    if (root === this.#root) return;
    this.#root = root;
    for (const watcher of [...this.#watchers]) watcher();
  }

  /** Calls `action` after each change. Returns a function that ends this. */
  watch(action: () => void): () => void {
    this.#watchers.add(action);
    return () => void this.#watchers.delete(action);
  }

  /** Does not follow links. */
  get(path: readonly string[]): FileTreeNode | null {
    let node: FileTreeNode | undefined = this.root;
    for (const part of path) {
      if (node?.type !== 'directory') return null;
      node = node.entries.get(part);
    }
    return node ?? null;
  }

  /** Puts something at a path, or removes what is there. The folder has to exist. */
  set(path: readonly string[], node: FileTreeNode | null, now: number): void {
    const replace = (parent: FileTreeNode, at: number): FileTreeNode => {
      if (at === path.length) return node ?? folder();
      if (parent.type !== 'directory') throw new FileError('ENOTDIR');
      const name = path[at]!;
      const entries = new Map(parent.entries);
      const old = entries.get(name);
      if (at === path.length - 1) {
        if (node) entries.set(name, node);
        else entries.delete(name);
        // A folder changes when something in it appears or goes away.
        return { ...parent, entries, modified: old && node ? parent.modified : now };
      }
      if (!old) throw new FileError('ENOENT');
      entries.set(name, replace(old, at + 1));
      return { ...parent, entries };
    };
    this.root = replace(this.root, 0);
  }
}

/** A tree that is made anew each time somebody looks, such as /proc. */
export class LiveTree extends Tree {
  readonly #make: () => FolderNode;

  constructor(make: () => FolderNode) {
    super();
    this.#make = make;
  }

  override get root(): FileTreeNode {
    return this.#make();
  }

  override set root(_: FileTreeNode) {
    throw new FileError('EROFS');
  }
}

export interface MountPoint {
  /** Where it is in the container. */
  at: string[];
  tree: Tree;
  /** Which part of the tree. It can be a file. */
  from: string[];
  readOnly: boolean;
  /** For `df` and `mount`. */
  name: string;
}

interface Place {
  /** In the container, with all links resolved except at the end. */
  path: string[];
  mount: MountPoint | null;
  node: FileTreeNode | null;
}

export interface NamedNode {
  name: string;
  node: FileTreeNode;
}

/** The files as a container sees them: its own tree, and what is mounted in it. Paths are absolute. */
export class Files {
  readonly tree: Tree;
  mounts: MountPoint[] = [];
  /** How many bytes programs have written, and read from the disk, for `docker stats`. */
  written = 0;
  loaded = 0;
  /** What was read once stays in memory. */
  readonly #cached = new WeakSet<FileTreeNode>();
  readonly #now: () => number;

  constructor(tree: Tree, now: () => number) {
    this.tree = tree;
    this.#now = now;
  }

  /** Throws ENOENT if there is nothing. Follows a link at the end unless `follow` is false. */
  stat(path: string, follow = true): FileTreeNode {
    const { node } = this.#find(path, follow);
    if (!node) throw new FileError('ENOENT');
    return node;
  }

  /** Null if there is nothing, for whatever reason. */
  look(path: string, follow = true): FileTreeNode | null {
    try {
      return this.#find(path, follow).node;
    } catch {
      return null;
    }
  }

  /** The path without any links in it. */
  real(path: string): string {
    return `/${this.#find(path, true).path.join('/')}`;
  }

  read(path: string): Uint8Array {
    const node = this.stat(path);
    if (node.type === 'directory') throw new FileError('EISDIR');
    if (node.type !== 'file') return new Uint8Array();
    this.load(node);
    return contentsOf(node);
  }

  /** Counts a file that is read, or a program that starts. */
  load(node: FileNode): void {
    if (this.#cached.has(node)) return;
    this.#cached.add(node);
    this.loaded += node.size;
  }

  readText(path: string): string {
    return new TextDecoder().decode(this.read(path));
  }

  list(path: string): NamedNode[] {
    const place = this.#find(path, true);
    if (!place.node) throw new FileError('ENOENT');
    if (place.node.type !== 'directory') throw new FileError('ENOTDIR');
    const names = [...place.node.entries.keys()].sort((a, b) => (a < b ? -1 : 1));
    return names.flatMap((name) => {
      const node = this.#at([...place.path, name]).node;
      return node ? [{ name, node }] : [];
    });
  }

  /** Creates the file if it is not there, with these attributes. */
  write(path: string, data: Uint8Array | string, { append = false, ...attributes }: Partial<Attributes> & { append?: boolean } = {}): void {
    const place = this.#find(path, true);
    const { node } = place;
    if (node?.type === 'directory') throw new FileError('EISDIR');
    if (node?.type === 'device') return;
    let bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (append && node?.type === 'file') {
      const old = contentsOf(node);
      const all = new Uint8Array(old.length + bytes.length);
      all.set(old);
      all.set(bytes, old.length);
      bytes = all;
    }
    this.written += data.length;
    const now = this.#now();
    const kept = node && { mode: node.mode, uid: node.uid, gid: node.gid };
    const written = file(bytes, { ...attributes, ...kept, modified: now });
    this.#cached.add(written);
    this.#put(place, written);
  }

  /** With `parents`, it also creates the folders above it, and it is fine if it exists. */
  makeFolder(path: string, { parents = false, ...attributes }: Partial<Attributes> & { parents?: boolean } = {}): void {
    const place = this.#find(path, true, parents);
    if (place.node) {
      if (parents && place.node.type === 'directory') return;
      throw new FileError('EEXIST');
    }
    const above = place.path.slice(0, -1);
    if (parents && above.length > 0) this.makeFolder(`/${above.join('/')}`, { parents, ...attributes });
    this.#put(this.#at(place.path), folder([], { ...attributes, modified: this.#now() }));
  }

  /** Puts a node at a path, whatever was there. It can come from another tree. */
  put(path: string, node: FileTreeNode): void {
    this.#put(this.#find(path, false), node);
  }

  remove(path: string, { recursive = false } = {}): void {
    const place = this.#find(path, false);
    if (!place.node) throw new FileError('ENOENT');
    if (place.node.type === 'directory' && place.node.entries.size > 0 && !recursive) throw new FileError('ENOTEMPTY');
    if (place.path.length === 0 || this.mounts.some(({ at }) => startsWith(at, place.path))) throw new FileError('EBUSY');
    this.#put(place, null);
  }

  includesMount(path: string): boolean {
    const entry = this.#find(path, false);
    if (!entry.node) throw new FileError('ENOENT');
    return this.mounts.some(({ at }) => startsWith(at, entry.path));
  }

  /** Two trees can share the same image nodes without sharing any writable files. */
  compare(path: string, other: Files, to: string, moving: boolean): 'same' | 'overlap' | 'rename' | 'copy' {
    const from = this.#find(path, false);
    const target = other.#find(to, false);
    if (!from.node) throw new FileError('ENOENT');
    const source = this.#stored(from);
    const destination = other.#stored(target);
    if (source.tree === destination.tree && from.node === target.node) return 'same';
    if (from.node.type === 'symlink' || target.node?.type === 'symlink') {
      const end = this.look(path);
      if (end && end === other.look(to) && (this.mountAt(path)?.tree ?? this.tree) === (other.mountAt(to)?.tree ?? other.tree)) return 'same';
    }
    if (this.#contains(from, destination) || other.#contains(target, source)) return 'overlap';
    if (target.mount?.readOnly || (moving && from.mount?.readOnly)) throw new FileError('EROFS');
    return this.tree === other.tree && from.mount === target.mount ? 'rename' : 'copy';
  }

  #stored({ mount, path }: Place) {
    return mount ? { tree: mount.tree, path: [...mount.from, ...path.slice(mount.at.length)] } : { tree: this.tree, path };
  }

  #contains(place: Place, other: { tree: Tree; path: string[] }): boolean {
    if (place.node?.type !== 'directory') return false;
    const here = this.#stored(place);
    if (here.tree === other.tree && startsWith(other.path, here.path)) return true;
    return this.mounts.some(({ at, tree, from }) => startsWith(at, place.path) && tree === other.tree && startsWith(other.path, from));
  }

  /** `to` is the new name, not the folder that it goes into. */
  move(path: string, to: string, how: 'replace' | 'refuse' | 'exchange' = 'replace'): void {
    const from = this.#find(path, false);
    const target = this.#find(to, false);
    if (!from.node) throw new FileError('ENOENT');
    if (how === 'refuse' && target.node) throw new FileError('EEXIST');
    if (how === 'exchange') {
      if (!target.node) throw new FileError('ENOENT');
      if (this.compare(path, this, to, true) !== 'rename') throw new FileError('EBUSY');
      if (this.mounts.some(({ at }) => startsWith(at, from.path) || startsWith(at, target.path))) throw new FileError('EBUSY');
      this.#put(target, from.node);
      return this.#put(from, target.node);
    }
    if (target.path.join('/') === from.path.join('/')) return;
    if (target.node?.type === 'directory' && from.node.type !== 'directory') throw new FileError('EISDIR');
    if (target.node && target.node.type !== 'directory' && from.node.type === 'directory') throw new FileError('ENOTDIR');
    if (target.node?.type === 'directory' && target.node.entries.size > 0) throw new FileError('ENOTEMPTY');
    if (this.mounts.some(({ at }) => startsWith(at, from.path))) throw new FileError('EBUSY');
    if (from.mount?.readOnly) throw new FileError('EROFS');
    this.#put(target, from.node);
    this.#put(this.#at(from.path), null);
  }

  change(path: string, attributes: Partial<Attributes>, follow = true): void {
    const place = this.#find(path, follow);
    if (!place.node) throw new FileError('ENOENT');
    this.#put(place, { ...place.node, ...attributes });
  }

  /** What is mounted at or above a path. Null for the container's own tree. */
  mountAt(path: string): MountPoint | null {
    return this.#find(path, true).mount;
  }

  #put(place: Place, node: FileTreeNode | null): void {
    if (place.mount?.readOnly) throw new FileError('EROFS');
    const { path } = place;
    if (path.length > 0) {
      const above = this.#at(path.slice(0, -1)).node;
      if (!above) throw new FileError('ENOENT');
      if (above.type !== 'directory') throw new FileError('ENOTDIR');
    }
    const stored = this.#stored(place);
    stored.tree.set(stored.path, node, this.#now());
  }

  /** What is at a path that has no links in it. */
  #at(path: string[]): Place {
    let mount: MountPoint | null = null;
    // A mount inside another one comes later in the list.
    for (const candidate of this.mounts) if (startsWith(path, candidate.at)) mount = candidate;
    const node = mount ? mount.tree.get([...mount.from, ...path.slice(mount.at.length)]) : this.tree.get(path);
    return { path, mount, node };
  }

  /** With `loose`, folders on the way can be missing. */
  #find(path: string, follow: boolean, loose = false): Place {
    const todo = path.split('/').filter((part) => part && part !== '.');
    let place = this.#at([]);
    let links = 0;
    while (todo.length > 0) {
      const part = todo.shift()!;
      if (place.node?.type !== 'directory' && !(loose && !place.node)) throw new FileError(place.node ? 'ENOTDIR' : 'ENOENT');
      if (part === '..') {
        place = this.#at(place.path.slice(0, -1));
        continue;
      }
      const next = this.#at([...place.path, part]);
      if (next.node?.type === 'symlink' && (follow || todo.length > 0)) {
        if (++links > 40) throw new FileError('ELOOP');
        const { target } = next.node;
        todo.unshift(...target.split('/').filter((part) => part && part !== '.'));
        if (target.startsWith('/')) place = this.#at([]);
      } else {
        place = next;
      }
    }
    if (path.endsWith('/') && place.node && place.node.type !== 'directory') throw new FileError('ENOTDIR');
    return place;
  }
}

const startsWith = (path: readonly string[], start: readonly string[]) => start.every((part, i) => path[i] === part);

/** What is different between two trees, for `docker diff`. */
export function* changes(before: FileTreeNode | null | undefined, after: FileTreeNode | null | undefined, path = ''): Generator<{ kind: 'changed' | 'added' | 'deleted'; path: string }> {
  if (before === after) return;
  if (!after) {
    yield { kind: 'deleted', path };
    return;
  }
  if (path) yield { kind: before ? 'changed' : 'added', path };
  if (after.type !== 'directory') return;
  const old = before?.type === 'directory' ? before.entries : new Map<string, FileTreeNode>();
  const names = [...new Set([...old.keys(), ...after.entries.keys()])].sort();
  for (const name of names) yield* changes(old.get(name), after.entries.get(name), `${path}/${name}`);
}
