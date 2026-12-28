// The kernel with a disk, but without programs. The test's own thread is the kernel
// thread, so a test can call everything that this one can.
import { platform } from '#platform';
import { Disk, type DiskOptions } from '../../src/disk.ts';
import { FileService } from '../../src/file-service.ts';
import type { ContainerSpec, Mount } from '../../src/types.ts';
import { StoredFiles } from '../../src/stored-files.ts';
import { commonImports, compileKernel, createKernelMemory, createSharedMemory, Kernel } from '../../src/kernel.ts';

let module: Promise<WebAssembly.Module> | undefined;

export class Rig {
  readonly kernel: Kernel;
  readonly disk: Disk;
  readonly files: StoredFiles;
  readonly #service: FileService;
  /** The kernel's numbers of containers. */
  #numbers = new Map<string, number>();

  static async start(options: DiskOptions): Promise<Rig> {
    const compiled = await (module ??= compileKernel(platform));
    const memory = createKernelMemory();
    const started = performance.timeOrigin + performance.now();
    const onPanic = (text: string) => {
      console.error(text);
      // Nothing can go on after that. In a browser, whoever waits runs into a time limit.
      globalThis.process?.exit(1);
    };
    const kernel = new Kernel(compiled, { kernel: memory, program: memory, shared: createSharedMemory() }, {
      ...commonImports(memory, started, { panic: onPanic, log: console.log }),
      set_flag: () => {},
    });
    kernel.check(kernel.host.boot(), 'boot');
    const forWorkers = { base: platform.base, module: compiled, started, onPanic, onLog: console.log };
    const disk = new Disk(platform, kernel, forWorkers, options);
    await disk.ready;
    return new Rig(kernel, disk, new FileService(platform, kernel, forWorkers));
  }

  private constructor(kernel: Kernel, disk: Disk, service: FileService) {
    this.kernel = kernel;
    this.disk = disk;
    this.#service = service;
    this.files = new StoredFiles(kernel, disk, service);
  }

  create(id: string, image: string, mounts: Mount[] = []): Promise<Files> {
    return this.#add(spec(id, image, mounts), 'create');
  }

  /** Opens a container that was created before. */
  open(id: string, image: string, mounts: Mount[] = []): Promise<Files> {
    return this.#add(spec(id, image, mounts), 'open');
  }

  async #add(spec: ContainerSpec, how: 'create' | 'open'): Promise<Files> {
    const number = this.kernel.check(this.kernel.host.create_container(), 'A container');
    this.#numbers.set(spec.id, number);
    try {
      await this.files[how](number, spec);
    } catch (error) {
      this.close(spec.id);
      throw error;
    }
    return new Files(this, number, spec);
  }

  /** The kernel forgets a container, but its files stay. */
  close(id: string): void {
    this.kernel.check(this.kernel.host.remove_container(this.#numbers.get(id)!), id);
    this.#numbers.delete(id);
    this.files.close(id);
  }

  async remove(id: string): Promise<void> {
    if (this.#numbers.has(id)) this.close(id);
    await this.files.remove(id);
  }

  /** Makes a moment. Without programs, the kernel's memory is all that there is besides the files. */
  async save(): Promise<Moment> {
    const number = await this.files.beginMoment();
    const memory = new Uint8Array(this.kernel.memory.buffer).slice();
    const moment = { number, memory, files: this.files.save(), numbers: new Map(this.#numbers) };
    this.files.goOn();
    return moment;
  }

  async goBack(moment: Moment): Promise<void> {
    await this.files.setBack(moment.number);
    this.#become(moment);
  }

  /** Becomes a machine that was somewhere else until now. */
  async load(moment: Moment, stores: ReadableStream<Uint8Array>): Promise<void> {
    await this.files.writeStores(stores);
    this.#become(moment);
  }

  #become({ memory, files, numbers }: Moment): void {
    const missing = memory.length - this.kernel.memory.buffer.byteLength;
    if (missing > 0) this.kernel.memory.grow(missing / 65536);
    new Uint8Array(this.kernel.memory.buffer).set(memory);
    this.files.restore(files);
    this.#numbers = new Map(numbers);
    this.files.goOn();
  }

  /** Of a container that is there again after `goBack`. */
  find(id: string, image: string, mounts: Mount[] = []): Files {
    return new Files(this, this.#numbers.get(id)!, spec(id, image, mounts));
  }

  stop(): Promise<void> {
    this.#service.stop();
    return this.disk.stop();
  }

  /** Ends the workers in the middle of whatever they do. */
  kill(): void {
    this.#service.stop();
    this.disk.kill();
  }
}

export interface Moment {
  number: number;
  memory: Uint8Array;
  files: ReturnType<StoredFiles['save']>;
  numbers: Map<string, number>;
}

/** The files of one container. */
export class Files {
  readonly #rig: Rig;
  readonly #spec: ContainerSpec;
  readonly number: number;

  constructor(rig: Rig, number: number, spec: ContainerSpec) {
    this.#rig = rig;
    this.#spec = spec;
    this.number = number;
  }

  /** What the engine provides with each start, such as `/etc/hosts`. */
  get files(): ContainerSpec['files'] {
    return this.#spec.files;
  }

  /** As if a program started, with everything mounted that it needs. */
  start(): Promise<void> {
    return this.#rig.files.start(this.number, this.#spec);
  }

  end(): void {
    this.#rig.files.end(this.number, this.#spec);
  }

  read(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes && new TextDecoder().decode(bytes);
  }

  bytes(path: string): Uint8Array | null {
    return this.#rig.files.readFile(this.number, path);
  }

  createDirectory(path: string): void {
    this.#rig.files.createDirectory(this.number, path);
  }

  link(path: string, target: string): void {
    this.#rig.files.createFile(this.number, path, { target });
  }

  write(path: string, content: string | Uint8Array, options: { mode?: number; uid?: number; gid?: number } = {}): void {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    this.#rig.files.createFile(this.number, path, { content: bytes, ...options });
  }

  /**
   * The same with a single call, as programs can do it. Otherwise the host writes in small pieces.
   * Returns by how much the kernel's memory has grown for that. It never gets smaller.
   */
  writeAtOnce(path: string, content: Uint8Array): number {
    const { kernel } = this.#rig;
    const text = new TextEncoder().encode(path);
    const [mode, now] = [0o644, Date.now()];
    const file = kernel.check(kernel.withBytes(text, (address) =>
      kernel.host.create_file(this.number, address, text.length, 0, 0, mode, 0, 0, now)), path);
    const growth = kernel.with(content.length, (address) => {
      kernel.bytes(address, content.length).set(content);
      const before = kernel.memory.buffer.byteLength;
      kernel.check(kernel.host.append_file(file, address, content.length), path);
      return kernel.memory.buffer.byteLength - before;
    });
    kernel.check(kernel.host.finish_file(file, mode, 0, 0, now), path);
    return growth;
  }
}

export function spec(id: string, image: string, mounts: Mount[] = []): ContainerSpec {
  return {
    id, image, mounts, hostname: 'rig', domainname: '', files: [], networks: [], ports: [], limits: {}, shmSize: 0, init: false,
    program: { args: ['/bin/sh'], env: [], workingDir: '/', user: '', terminal: null, input: false },
  } as unknown as ContainerSpec;
}

export const volume = (name: string, target: string, options: Partial<Extract<Mount, { type: 'volume' }>> = {}): Mount =>
  ({ type: 'volume', name, target, readOnly: false, subpath: null, copy: true, ...options });
