// Puts files in the kernel: from tar archives, and those that the engine provides.
// And mounts what a container has besides its own files.

import type { Files } from './containers.ts';
import { type Kernel, KernelError } from './kernel.ts';
import { cleanPath, readTar } from './tar.ts';
import { type ContainerSpec, isSocket, type Mount, type Place, type Rescued, RuntimeError } from './types.ts';

const encoder = new TextEncoder();

// How to mount something, as in the kernel's mounts.rs.
export const READ_ONLY = 1;
export const FAKE_OWNER = 16;
export const BY_NAME = 32;
/** Where Docker has its files on a PC. */
export const DOCKER = '/var/lib/docker';
/** What Docker adds to every `tmpfs`: nosuid, nodev and noexec. */
const TMPFS = 2 | 4 | 8;

/** How far a path is below `/`. */
const depth = (path: string): number => path.split('/').filter(Boolean).length;

/** Whatever is mounted inside of something else has to come later. */
export const inOrder = (mounts: Mount[]): Mount[] => mounts.toSorted((a, b) => depth(a.target) - depth(b.target));

/** Containers whose files are all in the kernel's memory. They come from a tar archive. */
export class MemoryFiles implements Files {
  protected readonly kernel: Kernel;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  create(number: number, _spec: ContainerSpec, archive?: Uint8Array): void | Promise<void> {
    this.#mountMemory(number, '/', 0o755);
    if (archive) unpack(this.kernel, number, archive);
    createFile(this.kernel, number, '/tmp', { mode: 0o1777 });
  }

  open(_number: number, { id }: ContainerSpec): void | Promise<void> {
    throw new Error(`The files of the container ${id} are gone`);
  }

  canOpen(_id: string): boolean {
    return false;
  }

  start(number: number, spec: ContainerSpec): void | Promise<void> {
    const { host } = this.kernel;
    this.kernel.check(host.unmount_all(number), 'The mounts');
    for (const path of ['/dev', '/proc', '/sys', '/etc']) this.createDirectory(number, path);
    this.kernel.check(host.mount_devices(number, spec.shmSize), '/proc, /dev and /sys');
    for (const [name, value] of Object.entries(spec.sysctls ?? {})) this.#set(number, name, value);
    for (const mount of inOrder(spec.mounts)) this.mount(number, mount, spec.id);
    for (const { path, text } of spec.files) {
      // Some programs look for this in `/proc/self/mountinfo`, to find the ID of their container.
      const origin = `${DOCKER}/containers/${spec.id}/${path.split('/').at(-1)}`;
      const lengths = [path, origin, text].map((part) => encoder.encode(part).length) as [number, number, number];
      this.kernel.withBytes(path + origin + text, (address) =>
        this.kernel.check(host.mount_file(number, address, ...lengths), path));
    }
    this.kernel.check(host.protect(number), '/proc and /sys');
  }

  #set(number: number, name: string, value: string): void {
    const path = `/proc/sys/${name.replaceAll('.', '/')}`;
    const length = encoder.encode(path).length;
    this.kernel.withBytes(path + value, (address, all) =>
      this.kernel.check(this.kernel.host.set_setting(number, address, length, all - length), `The sysctl ${name}`));
  }

  protected mount(number: number, mount: Mount, _id: string): void {
    if (mount.type === 'tmpfs') {
      const { target, mode, uid, gid, size, readOnly } = mount;
      this.createDirectory(number, target);
      const flags = readOnly ? TMPFS | READ_ONLY : TMPFS;
      this.#mountMemory(number, target, mode ?? 0o1777, uid ?? 0, gid ?? 0, flags, size ?? 0);
    } else if (!isSocket(mount)) {
      throw new Error('Volumes and images need a disk');
    }
  }

  addMount(_id: string, _mount: Mount, _number: number | null): Promise<void> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  removeMount(_id: string, _target: string, _number: number | null): Promise<Mount> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  async writeOut(): Promise<void> {}

  end(number: number, _spec: ContainerSpec): void {
    // What was in memory is gone now, as in Docker.
    this.kernel.host.unmount_all(number);
  }

  close(_id: string): void {
    // The kernel frees everything in memory with the container.
  }

  remove(_id: string): void | Promise<void> {}

  removeVolume(_name: string): void | Promise<void> {}

  copyFiles(_from: Place, _to: Place, _replaces: boolean): Promise<void> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  /** In memory, nothing gets to the disk. */
  async sealVolume(_name: string, _key: Uint8Array | null): Promise<void> {}

  rescueVolume(_from: string, _to: string): Promise<Rescued> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  storedVolumes(): Promise<string[]> {
    return Promise.resolve([]);
  }

  rescueContainer(_id: string): Promise<Rescued> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  openView(_place: Place, _isBare: boolean): Promise<number> {
    throw new RuntimeError('failed', 'This needs a disk');
  }

  readFile(number: number, path: string): Uint8Array | null {
    return readFile(this.kernel, number, path);
  }

  createFile(number: number, path: string, file: NewFile): void {
    createFile(this.kernel, number, path, file);
  }

  createDirectory(number: number, path: string): void {
    this.kernel.withBytes(path, (address, length) =>
      this.kernel.check(this.kernel.host.create_directory(number, address, length), path));
  }

  #mountMemory(number: number, path: string, mode: number, uid = 0, gid = 0, flags = 0, size = 0): void {
    const { host } = this.kernel;
    this.kernel.withBytes(path, (address, length) =>
      this.kernel.check(host.mount_memory(number, address, length, mode, uid, gid, flags, size), path));
  }
}

/** What the kernel calls the kinds of files. */
const FILE = 0;
const DIRECTORY = 1;
const SYMLINK = 2;
const LINK = 3;

const EEXIST = 17;

/** How much to copy to the kernel at once. */
const STEP = 1 << 20;

export interface NewFile {
  /** Without contents, a target or an original, it is a directory. */
  content?: Uint8Array;
  /** Where a symlink leads. */
  target?: string;
  /** The path of a file that exists. This becomes another name for it. */
  original?: string;
  mode?: number;
  uid?: number;
  gid?: number;
  /** Milliseconds since 1970. */
  modified?: number;
}

/** Creates a file, a directory or a link, and the directories above it. */
export function createFile(kernel: Kernel, container: number, path: string, file: NewFile): void {
  const { content, target, original, uid = 0, gid = 0, modified = Date.now() } = file;
  const kind = original !== undefined ? LINK : target !== undefined ? SYMLINK : content ? FILE : DIRECTORY;
  const mode = file.mode ?? { [FILE]: 0o644, [DIRECTORY]: 0o755, [SYMLINK]: 0o777, [LINK]: 0 }[kind];
  const pathBytes = encoder.encode(path);
  const targetBytes = encoder.encode(original ?? target ?? '');
  const text = new Uint8Array(pathBytes.length + targetBytes.length);
  text.set(pathBytes);
  text.set(targetBytes, pathBytes.length);
  const { host } = kernel;
  const open = kernel.withBytes(text, (address) =>
    host.create_file(container, address, pathBytes.length, targetBytes.length, kind, mode, uid, gid, modified));
  kernel.check(open, path);
  if (!content || kind !== FILE) return;
  try {
    if (content.length) {
      kernel.with(Math.min(STEP, content.length), (address) => {
        for (let at = 0; at < content.length; at += STEP) {
          const part = content.subarray(at, at + STEP);
          kernel.bytes(address, part.length).set(part);
          kernel.check(host.append_file(open, address, part.length), path);
        }
      });
    }
  } finally {
    kernel.check(host.finish_file(open, mode, uid, gid, modified), path);
  }
}

/**
 * Unpacks a tar archive at `/`. Returns the number of files. Devices are left out,
 * because `/dev` is not from the image.
 */
export function unpack(kernel: Kernel, container: number, archive: Uint8Array): number {
  let count = 0;
  for (const entry of readTar(archive)) {
    const { path, kind, mode, uid, gid, modified, target } = entry;
    if (!path) continue;
    const common = { mode, uid, gid, modified };
    try {
      if (kind === 'file') {
        createFile(kernel, container, `/${path}`, { ...common, content: entry.content });
      } else if (kind === 'link') {
        createFile(kernel, container, `/${path}`, { ...common, original: `/${cleanPath(target)}` });
      } else if (kind === 'symlink') {
        createFile(kernel, container, `/${path}`, { ...common, target });
      } else if (kind === 'directory') {
        createFile(kernel, container, `/${path}`, common);
      }
      count++;
    } catch (error) {
      // An archive can contain the same file twice. The first symlink stays.
      if (!(error instanceof KernelError && error.number === EEXIST)) throw error;
    }
  }
  return count;
}

/** Reads a whole file, or returns null if it does not exist. */
export function readFile(kernel: Kernel, container: number, path: string): Uint8Array<ArrayBuffer> | null {
  const { host } = kernel;
  const file = kernel.withBytes(path, (address, length) => host.open_file(container, address, length));
  if (file < 0) {
    if (file === -2 || file === -20) return null;
    kernel.check(file, path);
  }
  try {
    const parts: Uint8Array[] = [];
    let size = 0;
    kernel.with(65_536, (address) => {
      for (let count; (count = kernel.check(host.read_file(file, size, address, 65_536), path)) > 0; size += count) {
        parts.push(kernel.bytes(address, count).slice());
      }
    });
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return bytes;
  } finally {
    host.close_file(file);
  }
}
