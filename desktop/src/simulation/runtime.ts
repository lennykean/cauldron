// What the engine asks of the machine: containers, their programs and files.

import { RuntimeError, type Bytes, type ContainerSpec, type FileChange, type FileEdit, type FileInfo, type FolderEntry, type Limits, type LivePicture, type MachineInfo, type NetworkConnection, type Place, type PortConnection, type ProcessHandle, type ProcessInfo, type Program, type Programs, type RuntimeHost, type Space, type Usage } from '../../../machine/src/types.ts';
import { changes, contentsOf, file, FileError, Files, folder, link, sizeOf, type FileTreeNode } from './files.ts';
import type { StandInImages } from './images.ts';
import { Container, KERNEL_VERSION, type Kernel } from './kernel.ts';
import { SIGNALS, type Process } from './process.ts';
import { join, readTar, writeTar, type TarEntry } from './tar.ts';

/** Milliseconds to nanoseconds. */
const nano = (time: number) => Math.round(time * 1e6);

const KIND_BITS: Record<FileTreeNode['type'], number> = { pipe: 0o010000, device: 0o020000, directory: 0o040000, file: 0o100000, symlink: 0o120000, socket: 0o140000 };
const LETTERS = { running: 'R', sleeping: 'S', stopped: 'T' };

const infoOf = (process: Process): ProcessInfo => ({
  pid: process.pid,
  parent: process.parent,
  name: process.name,
  uid: process.user.uid,
  state: LETTERS[process.state],
  started: process.started,
  cpuTime: nano(process.cpu),
  memory: process.memoryInUse,
  threads: process.threads,
  terminal: process.terminal && 'pts/0',
  // A program that has changed its title has no arguments any more.
  args: process.command === process.args.join(' ') ? process.args : [process.command],
  listening: process.listening.map(({ protocol, address, port }) => ({ protocol, address, port })),
});

const HOST_CAPACITY = 300e9;

export class StandInRuntime implements RuntimeHost {
  readonly #kernel: Kernel;
  readonly #images: StandInImages;
  /** Nobody measures the files here. */
  #disk: Space = { size: HOST_CAPACITY, configured: false, used: 0.3e9, free: HOST_CAPACITY - 0.3e9, onDisk: 0.4e9, most: HOST_CAPACITY, raisedFrom: null, isKept: true, isDiskFull: false, deletion: null, place: 'disk' };

  constructor(kernel: Kernel, images: StandInImages) {
    this.#kernel = kernel;
    this.#images = images;
  }

  async info(): Promise<MachineInfo> {
    const { cpus, memory } = this.#kernel;
    return { platforms: ['linux/arm64'], cpus, memory, kernelVersion: KERNEL_VERSION };
  }

  async create(spec: ContainerSpec): Promise<void> {
    await this.#open(spec);
  }

  async start(spec: ContainerSpec): Promise<ProcessHandle> {
    const container = await this.#open(spec);
    await this.#kernel.outside.start(spec);
    return translated(() => container.start(spec));
  }

  async exec(id: string, program: Program): Promise<ProcessHandle> {
    const container = this.#kernel.container(id);
    if (!container.isRunning) throw new RuntimeError('failed', `Container ${id} is not running`);
    return translated(() => container.launch(program).handle);
  }

  async remove(id: string): Promise<void> {
    this.#kernel.containers.get(id)?.main?.signal(SIGNALS.KILL!);
    this.#kernel.containers.delete(id);
    this.#kernel.outside.forget(id);
  }

  async removeVolume(name: string): Promise<void> {
    this.#kernel.volumes.delete(name);
  }

  async mount(): Promise<void> {
    throw new RuntimeError('failed', 'The stand-in for the machine cannot mount anything in a container that runs');
  }

  async unmount(): Promise<void> {
    throw new RuntimeError('failed', 'The stand-in for the machine cannot take mounts away');
  }

  async copyFiles(): Promise<void> {
    throw new RuntimeError('failed', 'The stand-in for the machine cannot copy a volume or a container');
  }

  async rescueVolume(): Promise<never> {
    throw new RuntimeError('failed', 'The stand-in for the machine cannot repair a volume');
  }

  async storedVolumes(): Promise<string[]> {
    return [];
  }

  async rescueContainer(): Promise<never> {
    throw new RuntimeError('failed', 'The stand-in for the machine cannot repair a container');
  }

  // --- A container that runs ---------------------------------------------------------

  async pause(id: string): Promise<void> {
    this.#kernel.container(id).hold();
  }

  async unpause(id: string): Promise<void> {
    this.#kernel.container(id).goOn();
  }

  async update(id: string, limits: Limits): Promise<void> {
    const container = this.#kernel.container(id);
    container.spec = { ...container.spec, limits };
  }

  async joinNetwork(id: string, connection: NetworkConnection): Promise<void> {
    const container = this.#kernel.container(id);
    const others = container.spec.networks.filter(({ network }) => network !== connection.network);
    container.spec = { ...container.spec, networks: [...others, connection] };
    if (container.isRunning) this.#kernel.network.join(id, connection);
  }

  async leaveNetwork(id: string, network: string): Promise<void> {
    const container = this.#kernel.container(id);
    const address = container.spec.networks.find((other) => other.network === network)?.address;
    container.spec = { ...container.spec, networks: container.spec.networks.filter((other) => other.network !== network) };
    if (container.isRunning) this.#kernel.network.leave(id, network);
    this.#kernel.breakConnections(({ client, server }) => [client, server].some((end) => end.container === id && end.address === address));
  }

  async usage(id: string): Promise<Usage> {
    const { cpu, files, memoryInUse, networks, processes } = this.#kernel.container(id);
    return {
      cpuTime: nano(cpu),
      disk: { read: files.loaded, written: files.written },
      networks,
      memory: memoryInUse,
      threads: [...processes.values()].reduce((sum, { threads }) => sum + threads, 0),
    };
  }

  async processes(id: string): Promise<ProcessInfo[]> {
    return [...this.#kernel.container(id).processes.values()].map(infoOf);
  }

  async live(after?: number): Promise<LivePicture> {
    const { clock, connections, containers, memoryInUse } = this.#kernel;
    const { ended, ...news } = this.#kernel.newsSince(after);
    const running = [...containers.values()].filter(({ processes }) => processes.size > 0);
    return {
      time: clock.now(),
      memory: memoryInUse,
      space: this.#disk,
      waitsFor: null,
      refusals: [],
      programs: this.#roomFor(running.reduce((sum, { processes }) => sum + processes.size + 1, 0)),
      containers: running.map(({ id, cpu, memoryInUse }) => ({ id, cpuTime: nano(cpu), memory: memoryInUse, reserved: memoryInUse })),
      processes: running.flatMap(({ id, processes }) =>
        [...processes.values()].map((process) => ({ container: id, user: process.user.name, ...infoOf(process) }))),
      connections: [...ended, ...connections.values()].map((connection) => ({ ...connection })),
      ...news,
    };
  }

  #roomFor(running: number): Programs | null {
    const reserved = this.#kernel.memoryInUse;
    if (this.hasLostRoom) return { running, most: 100, reserved, isLost: true };
    return this.most === null ? null : { running, most: this.most, reserved };
  }

  /** As if the browser gave this tab nothing more. */
  hasLostRoom = false;

  /** How many programs a browser would have room for. Null if there is no limit. */
  most: number | null = null;

  /** From now on, it could delete everything, as a browser without a bookmark for the page. */
  promiseNothing(): void {
    this.#disk = { ...this.#disk, isKept: false };
  }

  async setDiskSize(limit: number | null): Promise<Space> {
    const size = limit ?? HOST_CAPACITY;
    if (size >= this.#disk.used) this.#disk = { ...this.#disk, configured: limit !== null, size, free: Math.min(size, HOST_CAPACITY) - this.#disk.used };
    return this.#disk;
  }

  async connect(id: string, port: number, options: { loopback?: boolean } = {}): Promise<PortConnection> {
    const { readable, writable } = await this.#kernel.network.connect(id, port, options);
    return { readable, writable };
  }

  // --- Files ---------------------------------------------------------------------------

  async stat(place: Place, path: string): Promise<FileInfo | null> {
    const node = this.#files(place).look(path, false);
    return node && describe(node);
  }

  async listFiles(place: Place, path: string): Promise<FolderEntry[]> {
    const files = this.#files(place);
    return translated(() => files.list(path)).map(({ name, node }) => {
      const target = node.type === 'symlink' ? files.look(`${path}/${name}`) : null;
      return { name, ...describe(node), targetMode: target && modeOf(target) };
    });
  }

  async readFiles(place: Place, path: string, name: string): Promise<Bytes> {
    return translated(() => new Blob([writeTar(archive(this.#files(place), path, name)) as Uint8Array<ArrayBuffer>]).stream());
  }

  async writeFiles(place: Place, path: string, bytes: Bytes, { keepKind, rollback = false }: { keepKind: boolean; rollback?: boolean }): Promise<void> {
    const files = this.#files(place);
    const entries = readTar(await collect(bytes));
    translated(() => {
      if (files.stat(path).type !== 'directory') throw new FileError('ENOTDIR');
      const created: { path: string; node: FileTreeNode; isDir: boolean }[] = [];
      const createdNodes = new Set<FileTreeNode>();
      const folders = new Map<string, number>();
      try {
        for (const entry of entries) {
          const name = `${path}/${entry.path}`;
          if (rollback) {
            const old = files.look(name, false);
            if (old && !(entry.type === 'directory' && old.type === 'directory' && createdNodes.has(old))) {
              throw new FileError('EEXIST');
            }
          }
          const added = unpack(files, name, entry, keepKind);
          if (rollback && added) {
            created.push({ path: name, node: added, isDir: entry.type === 'directory' });
            createdNodes.add(added);
          }
          if (entry.type === 'directory') folders.set(name, entry.modified);
        }
        // Adding a child changes the directory's time. The editor compares the whole archive.
        for (const [name, modified] of folders) {
          if (files.look(name, false)?.type === 'directory') files.change(name, { modified }, false);
        }
      } catch (error) {
        if (rollback) {
          for (const item of created.reverse()) {
            if (files.look(item.path, false) !== item.node) continue;
            if (item.isDir) {
              if (files.list(item.path).length === 0) files.remove(item.path, { recursive: false });
            } else {
              files.remove(item.path, { recursive: false });
            }
          }
        }
        throw error;
      }
    });
  }

  async writeFile(place: Place, path: string, data: Bytes, owner: { uid: number; gid: number }): Promise<void> {
    const contents = await collect(data);
    translated(() => this.#files(place).write(path, contents, owner));
  }

  async editFiles(place: Place, path: string, edit: FileEdit): Promise<string | null> {
    return translated(() => {
      const files = this.#files(place);
      if (files.includesMount(path)) return path;
      if (edit === 'check') return null;
      if (edit === 'remove') files.remove(path, { recursive: true });
      else if ('moveTo' in edit) files.move(path, edit.moveTo, 'refuse');
      else {
        if (files.includesMount(edit.exchangeWith)) return edit.exchangeWith;
        files.move(path, edit.exchangeWith, 'exchange');
      }
      return null;
    });
  }

  async compareFiles(place: Place, path: string, target: Place, to: string, moving = false) {
    return translated(() => this.#files(place).compare(path, this.#files(target), to, moving));
  }

  async moveFile(place: Place, path: string, to: string, how: 'replace' | 'refuse' | 'exchange' = 'replace'): Promise<void> {
    translated(() => this.#files(place).move(path, to, how));
  }

  async removeFiles(place: Place, path: string): Promise<void> {
    translated(() => this.#files(place).remove(path, { recursive: true }));
  }

  async changes(id: string): Promise<FileChange[]> {
    const { files, image } = this.#kernel.container(id);
    return [...changes(image, files.tree.root)];
  }

  async size(id: string): Promise<number> {
    const { files, image } = this.#kernel.container(id);
    return sizeOf(files.tree.root, image);
  }

  async volumeSize(name: string): Promise<number> {
    return sizeOf(this.#kernel.volume(name).root);
  }

  /** Everything that takes room, as the machine says it about its disk. */
  async stored(): Promise<{ kind: 'container' | 'volume' | 'layer'; id: string; size: number }[]> {
    const containers = await Promise.all([...this.#kernel.containers.keys()].map(async (id) => ({ kind: 'container' as const, id, size: await this.size(id) })));
    const volumes = await Promise.all([...this.#kernel.volumes.keys()].map(async (id) => ({ kind: 'volume' as const, id, size: await this.volumeSize(id) })));
    return [...containers, ...volumes, ...this.#images.stored()];
  }

  #files(place: Place): Files {
    if ('container' in place) return this.#kernel.container(place.container).files;
    return new Files(this.#kernel.volume(place.volume), () => this.#kernel.clock.now());
  }

  /** The engine can know a container that is not here, because it remembers more than this machine. */
  async #open(spec: ContainerSpec): Promise<Container> {
    const known = this.#kernel.containers.get(spec.id);
    if (known) return known;
    const container = new Container(this.#kernel, spec, await this.#images.root(spec.image));
    this.#kernel.containers.set(spec.id, container);
    return container;
  }
}

const modeOf = (node: FileTreeNode) => KIND_BITS[node.type] | node.mode;

function describe(node: FileTreeNode): FileInfo {
  const { type, uid, gid, modified } = node;
  const size = type === 'file' ? node.size : type === 'directory' ? 4096 : 0;
  return { mode: modeOf(node), uid, gid, size, modified: Math.round(modified), target: type === 'symlink' ? node.target : null };
}

async function collect(bytes: Bytes): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return join(chunks);
}

function* archive(files: Files, path: string, name: string): Generator<TarEntry> {
  const node = files.stat(path, false);
  const { type, mode, uid, gid, modified } = node;
  const about = { path: name, mode, uid, gid, modified };
  if (type === 'file') yield { ...about, type, data: contentsOf(node) };
  else if (type === 'symlink') yield { ...about, type, target: node.target };
  else if (type !== 'directory') yield { ...about, type };
  else {
    if (name) yield { ...about, type };
    for (const { name: child } of files.list(path)) yield* archive(files, `${path}/${child}`, name ? `${name}/${child}` : child);
  }
}

function unpack(files: Files, path: string, { type, mode, uid, gid, modified, data, target = '' }: TarEntry, keepKind: boolean): FileTreeNode | undefined {
  const old = files.look(path, false);
  const attributes = { mode, uid, gid, modified };
  if (keepKind && old && (old.type === 'directory') !== (type === 'directory')) {
    throw new RuntimeError('failed', old.type === 'directory' ? `cannot overwrite directory "${path}" with non-directory` : `cannot overwrite non-directory "${path}" with directory`);
  }
  if (type === 'directory') {
    if (old?.type === 'directory') {
      files.change(path, attributes);
      return undefined;
    }
    const created = folder([], attributes);
    files.put(path, created);
    return created;
  }
  if (type === 'symlink') {
    const created = link(target, attributes);
    files.put(path, created);
    return created;
  }
  if (type === 'hardlink') {
    const targetNode = files.stat(`/${target}`);
    files.put(path, targetNode);
    return targetNode;
  }
  if (type === 'file') {
    const created = file(data!.slice(), attributes);
    files.put(path, created);
    return created;
  }
  return undefined;
}

const KINDS: Partial<Record<FileError['code'], RuntimeError['kind']>> = { ENOENT: 'notFound', EEXIST: 'taken', ENOTDIR: 'notDirectory', EROFS: 'readOnly' };

/** Errors as the engine knows them. */
function translated<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof FileError) throw new RuntimeError(KINDS[error.code] ?? 'failed', error.message);
    throw error;
  }
}
