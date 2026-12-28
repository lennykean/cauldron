// The files of containers that come from images, and volumes. They are in stores, which
// only the disk worker opens. The kernel has the file systems, and this connects them
// with each other: what is mounted where, and what is copied to a new volume.

import type { DiskStamp, DiskStampCheck } from './disk-generation.ts';
import { combineStoreErrors } from './disk-stores.ts';
import type { Directory, Disk, OpenFiles } from './disk.ts';
import type { FileService } from './file-service.ts';
import type { ViewSpec } from './files-worker.ts';
import { BY_NAME, DOCKER, FAKE_OWNER, inOrder, MemoryFiles, READ_ONLY } from './files.ts';
import { EBUSY, ENOENT, ENOTDIR, EXDEV, KernelError, type Kernel } from './kernel.ts';
import { cleanPath } from './tar.ts';
import { type ContainerSpec, isSocket, type Mount, type Place, type Rescued, RuntimeError } from './types.ts';

type VolumeMount = Extract<Mount, { type: 'volume' }>;
/** What comes from stores. */
type StoredMount = VolumeMount | Extract<Mount, { type: 'image' }>;

const isVolume = (mount: Mount): mount is VolumeMount => mount.type === 'volume';
const isStored = (mount: Mount): mount is StoredMount => isVolume(mount) || mount.type === 'image';

/** Names the files that a mount shows, whichever part of them it is. */
const sourceOf = (mount: StoredMount): string =>
  isVolume(mount) ? `volume ${mount.name}` : `image ${mount.image}`;

function flagsOf(mount: StoredMount): number {
  if (!isVolume(mount)) return READ_ONLY;
  const { readOnly, file, fakeOwner } = mount;
  return (readOnly ? READ_ONLY : 0) | (file ? BY_NAME : 0) | (fakeOwner ? FAKE_OWNER : 0);
}

const encoder = new TextEncoder();

/** What has to be known to find the files of a container. The disk has it too, for after a restart. */
type Origin = Pick<ContainerSpec, 'image' | 'mounts'>;

/** The part of a digest that is in the names of stores. */
const hex = (digest: string): string => digest.replace(/^sha256:/, '');

/** Names a place for the files worker. */
const nameOf = (place: Place): string =>
  'volume' in place ? `The volume ${place.volume}` : `The container ${place.container}`;

/** Says in Docker's words what is wrong with a part of a volume or an image. */
function explain(error: unknown, mount: StoredMount): string {
  const { subpath } = mount;
  const base = isVolume(mount) ? `${DOCKER}/volumes/${mount.name}/_data` : `${DOCKER}/image/${hex(mount.image)}`;
  const number = subpath && error instanceof KernelError && error.number;
  if (number === EXDEV) return `path concatenation escapes the base directory, base: ${base}, subpath: ${subpath}`;
  const path = `${base}/${subpath}`;
  if (number === ENOENT) return `cannot access path ${path}: lstat ${path}: no such file or directory`;
  return (error as Error).message;
}

/** Everything on the disk, for moments of the whole machine. See docs/saving.md. */
export interface StoreMoments {
  /**
   * Makes a moment out of how all files are now, and returns its number. When it resolves, no worker
   * changes files or uses the kernel's memory until `goOn`. What the kernel has not written yet is
   * only in its memory.
   */
  beginMoment(): Promise<number>;
  /** Flushes writes, captures a durable `DiskStamp`, and holds disk & file workers until `goOn` / `goOnAndReopen`. */
  beginCheckpoint(generation: number): Promise<DiskStamp>;
  /** Verifies a captured `DiskStamp` without modifying any store. */
  verifyStamp(expected: DiskStamp): Promise<DiskStampCheck>;
  /** Verifies `expected`, closes open stores, and holds disk & file workers until `goOnAndReopen`. */
  prepareRestore(expected: DiskStamp): Promise<void>;
  /** Resumes disk & file workers and awaits full store reopen + file-worker reattachment. */
  goOnAndReopen(): Promise<void>;
  /**
   * Makes everything on the disk as it was at a moment. What has changed since the last one is lost.
   * Then all stand still, as above. Before `goOn`, the kernel has to get the memory of that moment.
   */
  setBack(moment: number): Promise<void>;
  goOn(): void;
  /** Nobody wants to go back to this moment any more. */
  forgetMoment(moment: number): Promise<void>;
  /** All files as they were at a moment. The machine goes on in the meantime. */
  readStores(moment: number): ReadableStream<Uint8Array<ArrayBuffer>>;
  /** Takes the files of another machine, if there are none yet. After that it is as with `setBack`. */
  writeStores(stream: ReadableStream<Uint8Array>): Promise<void>;
}

/** What this thread knows about the files, for `save`. */
interface Saved {
  sources: Map<string, Map<string, OpenFiles>>;
  origins: Map<string, Origin>;
  texts: Map<string, ContainerSpec['files']>;
}

/** Several who want to see the same files. Each gets a view of its own. */
interface Group {
  count: number;
  views: Promise<number[]>;
}

export class StoredFiles extends MemoryFiles implements StoreMoments {
  readonly #disk: Disk;
  readonly #service: FileService;
  /**
   * The volumes and images that each container has mounted, by `sourceOf`. They stay open while the
   * machine knows the container.
   */
  #sources = new Map<string, Map<string, OpenFiles>>();
  #origins = new Map<string, Origin>();
  /** What the engine provided for the last start of each container. */
  #texts = new Map<string, ContainerSpec['files']>();
  /** Files that somebody is about to use must not be deleted, so these happen one after the other. */
  #last: Promise<unknown> = Promise.resolve();
  /** Those who wait for views of the same files. */
  readonly #groups = new Map<string, Group>();
  /** Ends the time when everything stands still. */
  #goOn = () => {};

  constructor(kernel: Kernel, disk: Disk, service: FileService) {
    super(kernel);
    this.#disk = disk;
    this.#service = service;
  }

  override async create(number: number, spec: ContainerSpec, archive?: Uint8Array): Promise<void> {
    if (archive) {
      await super.create(number, spec, archive);
    } else {
      await this.#remember(spec);
      await this.#openRoot(number, spec);
      this.kernel.check(this.kernel.host.prepare_layer(number), 'The files of the container');
    }
    await this.#openSources(spec.id, spec.mounts);
    // Docker fills all of them from the image, before it mounts any.
    for (const mount of inOrder(spec.mounts).filter(isVolume)) {
      if (mount.copy) await this.#fill(number, mount, spec.id);
    }
  }

  override async open(number: number, spec: ContainerSpec): Promise<void> {
    if (!(await this.#find(spec.id))) throw new Error(`The files of the container ${spec.id} are gone`);
    await this.#openRoot(number, spec);
    await this.#openSources(spec.id, spec.mounts);
  }

  override canOpen(id: string): boolean {
    return this.#origins.has(id) && !this.#disk.isInMemory;
  }

  async #remember({ id, image, mounts }: Origin & { id: string }): Promise<void> {
    const origin: Origin = { image, mounts };
    await this.#disk.remember(id, JSON.stringify(origin));
    this.#origins.set(id, origin);
  }

  async #find(id: string): Promise<Origin | null> {
    if (!this.#origins.has(id)) {
      const text = await this.#disk.recall(id);
      if (text) this.#origins.set(id, JSON.parse(text) as Origin);
    }
    return this.#origins.get(id) ?? null;
  }

  /** The same for a container that has to be there. */
  async #know(id: string): Promise<Origin> {
    const origin = await this.#find(id);
    if (!origin) throw new RuntimeError('failed', `There is no container ${id}`);
    return origin;
  }

  async #openRoot(number: number, { id, image }: ContainerSpec): Promise<void> {
    const root = await this.#disk.openContainer(id, hex(image));
    try {
      this.#mount(number, root, '/');
    } finally {
      // What is mounted stays open.
      this.kernel.host.release_files(root);
    }
  }

  /** Opens those that are not open yet for this container. */
  async #openSources(id: string, mounts: Mount[]): Promise<void> {
    const sources = this.#sources.get(id) ?? new Map<string, OpenFiles>();
    this.#sources.set(id, sources);
    for (const mount of mounts.filter(isStored)) {
      const name = sourceOf(mount);
      if (!sources.has(name)) sources.set(name, await this.#openSource(mount));
    }
  }

  #openSource(mount: StoredMount): Promise<OpenFiles> {
    return isVolume(mount) ? this.#disk.openVolume(mount.name) : this.#disk.openImage(hex(mount.image));
  }

  protected override mount(number: number, mount: Mount, id: string): void {
    if (!isStored(mount)) return super.mount(number, mount, id);
    const { subpath } = mount;
    try {
      // An image is not in one place on the disk, because it has layers.
      const origin = isVolume(mount) ? [`${DOCKER}/volumes/${mount.name}/_data`, subpath].filter(Boolean).join('/') : '';
      this.#mount(number, this.#source(id, mount), mount.target, { part: subpath ?? '', origin, flags: flagsOf(mount) });
    } catch (error) {
      throw new Error(explain(error, mount));
    }
  }

  #source(id: string, mount: StoredMount): OpenFiles {
    const files = this.#sources.get(id)?.get(sourceOf(mount));
    if (files === undefined) throw new Error(`The ${sourceOf(mount)} is not open`);
    return files;
  }

  override async start(number: number, spec: ContainerSpec): Promise<void> {
    // It can have other mounts than at the last start.
    await this.#openSources(spec.id, spec.mounts);
    await super.start(number, spec);
    this.#texts.set(spec.id, spec.files);
    const { mounts } = this.#origins.get(spec.id) ?? {};
    if (mounts && JSON.stringify(mounts) !== JSON.stringify(spec.mounts)) await this.#remember(spec);
  }

  /** New views wait for this turn. Finish fallible I/O before changing live mounts, especially tmpfs. */
  async #changeMounts(id: string, before: Origin, mounts: Mount[], apply: () => void): Promise<void> {
    const next = { image: before.image, mounts };
    await this.#service.renew(nameOf({ container: id }));
    await this.#disk.remember(id, JSON.stringify(next));
    try {
      apply();
    } catch (error) {
      try {
        await this.#disk.remember(id, JSON.stringify(before));
      } catch (restore) {
        throw combineStoreErrors(error, restore);
      }
      throw error;
    }
    this.#origins.set(id, next);
  }

  override addMount(id: string, mount: Mount, number: number | null): Promise<void> {
    return this.#inTurn(async () => {
      const before = await this.#know(id);
      if (before.mounts.some(({ target }) => cleanPath(target) === cleanPath(mount.target))) {
        throw new RuntimeError('failed', `Duplicate mount point: ${mount.target}`);
      }
      try {
        if (number !== null) {
          await this.#openSources(id, [mount]);
          if (isVolume(mount) && mount.copy) await this.#fill(number, mount, id);
        }
        await this.#changeMounts(id, before, [...before.mounts, mount], () => {
          if (number !== null) this.mount(number, mount, id);
        });
      } catch (error) {
        this.#release(id, before.mounts);
        throw error;
      }
    });
  }

  override removeMount(id: string, target: string, number: number | null): Promise<Mount> {
    return this.#inTurn(async () => {
      const before = await this.#know(id);
      const mount = before.mounts.find((mount) => cleanPath(mount.target) === cleanPath(target));
      if (!mount) throw new RuntimeError('notFound', `Nothing is mounted at ${target}`);
      const others = before.mounts.filter((other) => other !== mount);
      await this.#changeMounts(id, before, others, () => {
        if (number === null || isSocket(mount)) return;
        const result = this.kernel.withBytes(target, (address, length) => this.kernel.host.unmount(number, address, length));
        if (result === -EBUSY) throw new RuntimeError('failed', `Something else is mounted in ${target}`);
        this.kernel.check(result, target);
      });
      this.#release(id, others);
      return mount;
    });
  }

  /** From now on, a container only needs the files that these mounts show. */
  #release(id: string, mounts: Mount[]): void {
    const wanted = new Set(mounts.filter(isStored).map(sourceOf));
    const sources = this.#sources.get(id);
    for (const [name, files] of sources ?? []) {
      if (wanted.has(name)) continue;
      this.kernel.host.release_files(files);
      sources!.delete(name);
    }
  }

  override end(number: number, spec: ContainerSpec): void {
    super.end(number, spec);
    // Perhaps nobody waits for the end of its programs. An error comes back later.
    this.writeOut().catch(() => {});
  }

  override writeOut(): Promise<void> {
    return this.#disk.writeOut();
  }

  override close(id: string): void {
    this.#release(id, []);
    this.#sources.delete(id);
  }

  override remove(id: string): Promise<void> {
    return this.#inTurn(async () => {
      this.close(id);
      await this.#service.leave(nameOf({ container: id }));
      await this.#disk.deleteContainer(id);
      this.#origins.delete(id);
      this.#texts.delete(id);
    });
  }

  override removeVolume(name: string): Promise<void> {
    return this.#inTurn(async () => {
      await this.#service.leave(nameOf({ volume: name }));
      await this.#disk.deleteVolume(name);
    });
  }

  /** Others can use both in the meantime, so this does not wait for its turn. */
  override async copyFiles(from: Place, to: Place, replaces: boolean): Promise<void> {
    if ('container' in from !== 'container' in to) throw new RuntimeError('failed', 'A container is not a volume');
    if ('container' in from) {
      if (this.#disk.isInMemory) throw new RuntimeError('failed', 'The files of containers are not on the disk');
      const { image } = await this.#know(from.container);
      const other = 'container' in to ? await this.#find(to.container) : null;
      if (other && other.image !== image) throw new RuntimeError('failed', 'The containers have different images');
    }
    await this.#disk.copy(from, to, replaces);
  }

  override sealVolume(name: string, key: Uint8Array | null): Promise<void> {
    return this.#inTurn(() => this.#disk.sealVolume(name, key));
  }

  override rescueVolume(from: string, to: string): Promise<Rescued> {
    return this.#disk.rescueVolume(from, to);
  }

  override storedVolumes(): Promise<string[]> {
    return this.#disk.volumes();
  }

  override rescueContainer(id: string): Promise<Rescued> {
    return this.#inTurn(async () => {
      const { image } = await this.#know(id);
      return this.#disk.rescueContainer(id, hex(image));
    });
  }

  #inTurn<T>(act: () => Promise<T>): Promise<T> {
    const result = this.#last.then(act);
    this.#last = result.catch(() => {});
    return result;
  }

  // --- Moments ----------------------------------------------------------------------------------

  beginMoment(): Promise<number> {
    return this.#standStill(false, () => this.#disk.beginMoment());
  }

  beginCheckpoint(generation: number): Promise<DiskStamp> {
    return this.#standStill(false, () => this.#disk.beginCheckpoint(generation));
  }

  verifyStamp(expected: DiskStamp): Promise<DiskStampCheck> {
    return this.#disk.verifyStamp(expected);
  }

  prepareRestore(expected: DiskStamp): Promise<void> {
    return this.#standStill(true, () => this.#disk.prepareRestore(expected));
  }

  async goOnAndReopen(): Promise<void> {
    try {
      await Promise.all([this.#disk.goOnAndReopen(), this.#service.goOnAndWait()]);
    } finally {
      this.#goOn();
    }
  }

  setBack(moment: number): Promise<void> {
    return this.#standStill(true, () => this.#disk.setBack(moment));
  }

  writeStores(stream: ReadableStream<Uint8Array>): Promise<void> {
    return this.#standStill(true, () => this.#disk.writeStores(stream));
  }

  goOn(): void {
    this.#disk.goOn();
    this.#service.goOn();
    this.#goOn();
  }

  forgetMoment(moment: number): Promise<void> {
    return this.#disk.forgetMoment(moment);
  }

  readStores(moment: number): ReadableStream<Uint8Array<ArrayBuffer>> {
    return this.#disk.readStores(moment);
  }

  /** `isOver` says that the kernel's memory will be another one after this. */
  #standStill<T>(isOver: boolean, act: () => Promise<T>): Promise<T> {
    const done = Promise.withResolvers<T>();
    this.#inTurn(async () => {
      const over = Promise.withResolvers<void>();
      this.#goOn = over.resolve;
      try {
        // The files worker may need the disk first.
        await this.#service.hold(isOver);
        done.resolve(await act());
      } catch (error) {
        this.#service.goOn();
        return done.reject(error);
      }
      await over.promise;
    });
    return done.promise;
  }

  /** What this thread knows. The kernel's part of it is in its memory. */
  save(): Saved {
    const sources = new Map([...this.#sources].map(([id, files]) => [id, new Map(files)]));
    return { sources, origins: new Map(this.#origins), texts: new Map(this.#texts) };
  }

  restore({ sources, origins, texts }: Saved): void {
    this.#sources = new Map([...sources].map(([id, files]) => [id, new Map(files)]));
    this.#origins = new Map(origins);
    this.#texts = new Map(texts);
  }

  // --- For the engine ------------------------------------------------------------------------------

  /**
   * Opens a view of these files for the files worker, and returns its number. `isBare` leaves out
   * everything that is mounted.
   *
   * This asks the disk about every mount. A debugger or a compiler looks for hundreds of files at once, so those
   * who want the same files while the first one waits get their views together with it.
   */
  override async openView(place: Place, isBare: boolean): Promise<number> {
    const name = nameOf(place);
    const key = `${name} ${isBare}`;
    let group = this.#groups.get(key);
    if (!group) {
      const begun: Group = { count: 0, views: this.#inTurn(() => this.#openViews(place, isBare, () => {
        // Whoever comes from here on needs another turn.
        if (this.#groups.get(key) === begun) this.#groups.delete(key);
        return begun.count;
      })) };
      group = begun;
      this.#groups.set(key, group);
    }
    const index = group.count++;
    return (await group.views)[index];
  }

  /** `close` ends the time when others can join, and says how many views they need. */
  async #openViews(place: Place, isBare: boolean, close: () => number): Promise<number[]> {
    const open: OpenFiles[] = [];
    const use = (files: OpenFiles) => {
      open.push(files);
      return files;
    };
    try {
      const spec = await this.#describe(place, isBare, use);
      return await this.#service.open(nameOf(place), spec, close());
    } catch (error) {
      close();
      throw error;
    } finally {
      // From here on, the views keep them open.
      for (const files of open) this.kernel.host.release_files(files);
    }
  }

  async #describe(place: Place, isBare: boolean, use: (files: OpenFiles) => OpenFiles): Promise<ViewSpec> {
    if ('volume' in place) return { files: use(await this.#disk.openVolume(place.volume)), mounts: [], texts: [] };
    const id = place.container;
    const origin = await this.#know(id);
    const files = use(await this.#disk.openContainer(id, hex(origin.image)));
    const mounts: ViewSpec['mounts'] = [];
    if (isBare) return { files, mounts, texts: [] };
    for (const mount of inOrder(origin.mounts).filter(isStored)) {
      const files = use(await this.#openSource(mount));
      mounts.push({ files, target: mount.target, part: mount.subpath ?? '', flags: flagsOf(mount) });
    }
    return { files, mounts, texts: this.#texts.get(id) ?? [] };
  }

  /** Copies what the image has at the place of a volume. There is nothing to copy if one of them is a file. */
  async #fill(number: number, mount: VolumeMount, id: string): Promise<void> {
    const { host } = this.kernel;
    const { target, subpath } = mount;
    const from = this.#look(target, (...args) => host.find_files(number, ...args));
    try {
      // Docker only complains about a missing part when the container starts.
      const to = from && this.#look(subpath || '.', (...args) => host.find_part(this.#source(id, mount), ...args));
      if (to) await this.#disk.fill(to, from);
    } catch (error) {
      throw new Error(`failed to populate volume: ${explain(error, mount)}`);
    }
  }

  /** `origin` is where Docker would have these files on the PC. */
  #mount(number: number, files: OpenFiles, path: string, { part = '', origin = '', flags = 0 } = {}): void {
    const { host } = this.kernel;
    const texts = [path, part, origin].map((text) => encoder.encode(text));
    this.kernel.withBytes(path + part + origin, (address) =>
      this.kernel.check(
        host.mount_files(number, files, address, texts[0].length, texts[1].length, texts[2].length, flags),
        path,
      ));
  }

  /** Finds a directory. Returns null if there is none. */
  #look(path: string, find: (path: number, length: number, to: number) => number): Directory | null {
    return this.kernel.with(16, (found) => {
      const result = this.kernel.withBytes(path, (address, length) => find(address, length, found));
      if (result === -ENOENT || result === -ENOTDIR) return null;
      this.kernel.check(result, path);
      const view = this.kernel.view(found, 16);
      return { node: view.getBigUint64(0, true), files: view.getUint32(8, true) };
    });
  }
}
