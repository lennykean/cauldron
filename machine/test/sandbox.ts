// Helpers for tests that run containers. The same tests run in Node and in Chrome.
import {
  type ContainerSpec,
  Machine,
  type MachineEvents,
  type MachineOptions,
  type Mount,
  type NetworkConnection,
  type OpenPort,
  type ProcessHandle,
  type Program,
  type Refusal,
} from '../src/machine.ts';
import { RESOLV_CONF } from '../src/dns.ts';
import type { NewFile } from '../src/files.ts';
import { type ImageStore, openImageStore } from '../src/images.ts';

/** Reads a file for a test: `programs/NAME.wasm` or `rootfs/NAME.tar`. */
export type Read = (path: string) => Promise<Uint8Array<ArrayBuffer>>;

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunOptions = Partial<Omit<Program, 'args'>>;

const PROGRAMS = ['bench', 'calls', 'cat', 'churn', 'echo', 'jumps', 'launch', 'produce', 'sockets', 'spin', 'storm', 'true', 'verify', 'yes'];
const PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const decode = (parts: Uint8Array[]) => {
  const decoder = new TextDecoder();
  return parts.map((part) => decoder.decode(part, { stream: true })).join('') + decoder.decode();
};

export const encode = (text: string) => new TextEncoder().encode(text);
/** A port of the PC that is probably free. A page cannot ask for one, and others run these tests at the same time. */
export const anyPort = () => 20_000 + Math.floor(28_000 * Math.random());
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function expect(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(what);
}

export function expectEqual(actual: unknown, expected: unknown, what = 'The result'): void {
  const [a, b] = [actual, expected].map((value) => JSON.stringify(value, null, 1));
  if (a !== b) throw new Error(`${what} is wrong.\nExpected: ${b}\nBut it is: ${a}`);
}

/** Waits until `look` returns something true. */
export async function until<T>(
  look: () => T | Promise<T>,
  what: string,
  seconds = 10,
): Promise<Exclude<T, false | null | undefined>> {
  const end = performance.now() + 1000 * seconds;
  for (;;) {
    const result = await look();
    if (result) return result as Exclude<T, false | null | undefined>;
    if (performance.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(2);
  }
}

/** A place in a network, for `Sandbox.container`. The networks are 172.18.0.0/16, 172.19.0.0/16 and so on. */
export const inNetwork = (network: number, host: number, ...names: string[]): NetworkConnection => ({
  network: `network${network}`,
  address: `172.${17 + network}.0.${host}`,
  prefixLength: 16,
  gateway: `172.${17 + network}.0.1`,
  mac: `02:42:ac:${(17 + network).toString(16)}:00:${host.toString(16).padStart(2, '0')}`,
  names,
});

export const volume = (name: string, target: string): Mount =>
  ({ type: 'volume', name, target, readOnly: false, subpath: null, copy: true });

/** What the machine tells without being asked. */
interface News {
  log: string[];
  refusals: Refusal[];
  /** The ports that containers publish now. */
  open: OpenPort[];
}

/** A machine for one test, and the containers in it. */
export class Sandbox {
  machine: Machine;
  readonly read: Read;
  readonly news: News;
  readonly #options: MachineOptions & MachineEvents;
  /** Only with a disk. */
  readonly #store: ImageStore | null;
  /** The IDs of the images that are in there. */
  readonly #images = new Map<string, Promise<string>>();
  #next = 1;

  static async start(read: Read, options: MachineOptions & MachineEvents = {}): Promise<Sandbox> {
    const news: News = { log: [], refusals: [], open: [] };
    const { storage, base } = options;
    const store = storage ? await openImageStore({ folder: storage.folder, base }) : null;
    const machine = await Machine.start({
      ...options,
      onLog: (text) => news.log.push(text),
      onRefused: (refusal) => news.refusals.push(refusal),
      onOpenPorts: (ports) => (news.open = ports),
    });
    return new Sandbox(machine, read, news, options, store);
  }

  private constructor(
    machine: Machine,
    read: Read,
    news: News,
    options: MachineOptions & MachineEvents,
    store: ImageStore | null,
  ) {
    this.machine = machine;
    this.read = read;
    this.news = news;
    this.#options = options;
    this.#store = store;
  }

  get log(): string[] {
    return this.news.log;
  }

  /** Names of all store files currently in the disk folder (works in Node and Chrome OPFS). */
  async listFiles(): Promise<string[]> {
    const folder = this.#options.storage?.folder;
    if (!folder) throw new Error('This sandbox has no disk folder');
    if (typeof folder === 'string') {
      const fs = (globalThis as { process: { getBuiltinModule(name: string): typeof import('node:fs') } }).process.getBuiltinModule('node:fs');
      return fs.readdirSync(folder).sort();
    }
    const names: string[] = [];
    for await (const name of (folder as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys()) names.push(name);
    return names.sort();
  }

  /** Stops the running machine and starts a fresh one on the same disk folder (simulating a tab close). */
  async restart(): Promise<Machine> {
    await this.machine.stop();
    this.machine = await Machine.start({
      ...this.#options,
      onLog: (text) => this.news.log.push(text),
      onRefused: (refusal) => this.news.refusals.push(refusal),
      onOpenPorts: (ports) => (this.news.open = ports),
    });
    return this.machine;
  }

  /** A container with the kernel's test programs in /bin, or with the files of an image. */
  async container(image?: string, settings: Partial<ContainerSpec> = {}): Promise<Container> {
    const id = (this.#next++).toString(16).padStart(64, '0');
    const spec = { ...specFor(id), ...settings };
    if (this.#store) {
      const key = image ?? '';
      if (!this.#images.has(key)) this.#images.set(key, this.#add(key, this.#store));
      spec.image = (await this.#images.get(key))!;
      await this.machine.create(spec);
      if (!image) {
        const programs = await Promise.all(PROGRAMS.map(async (name): Promise<[string, NewFile]> =>
          [`/bin/${name}`, { content: await this.read(`programs/${name}.wasm`), mode: 0o755 }]));
        await this.machine.addFiles(id, programs);
      }
      return new Container(this.machine, spec);
    }
    await this.machine.create(spec, image ? await this.read(`rootfs/${image}.tar`) : undefined);
    if (!image) {
      const programs = await Promise.all(PROGRAMS.map(async (name): Promise<[string, NewFile]> =>
        [`/bin/${name}`, { content: await this.read(`programs/${name}.wasm`), mode: 0o755 }]));
      await this.machine.addFiles(id, programs);
    }
    return new Container(this.machine, spec);
  }

  /** Makes an image with one layer (empty tar when `name` is empty). Returns its ID. */
  async #add(name: string, store: ImageStore): Promise<string> {
    const bytes = name ? await this.read(`rootfs/${name}.tar`) : new Uint8Array(1024);
    const { digest } = await store.addLayer(new Blob([bytes]).stream());
    const config = { architecture: 'arm64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [digest] } };
    return (await store.addImage(JSON.stringify(config))).id;
  }

  async stop(): Promise<void> {
    await this.machine.stop();
    this.#store?.close();
  }
}

function specFor(id: string): ContainerSpec {
  return {
    id,
    image: '',
    program: programOf([]),
    hostname: 'test',
    domainname: '',
    files: [{ path: '/etc/resolv.conf', text: RESOLV_CONF }],
    mounts: [],
    networks: [],
    ports: [],
    limits: {},
    shmSize: 64 << 20,
    init: false,
  };
}

export const programOf = (args: string[], options: RunOptions = {}): Program =>
  ({ args, env: [PATH], workingDir: '/', user: '', terminal: null, input: false, ...options });

export class Container {
  readonly machine: Machine;
  readonly spec: ContainerSpec;

  constructor(machine: Machine, spec: ContainerSpec) {
    this.machine = machine;
    this.spec = spec;
  }

  /** Starts the main program. */
  async start(args: string[], options?: RunOptions): Promise<Running> {
    return new Running(await this.machine.start({ ...this.spec, program: programOf(args, options) }));
  }

  /** Starts another program next to the main one. */
  async exec(args: string[], options?: RunOptions): Promise<Running> {
    return new Running(await this.machine.exec(this.spec.id, programOf(args, options)));
  }

  /** Runs the main program to its end. */
  async run(args: string[], options?: RunOptions & { type?: string }): Promise<Result> {
    const { type, ...rest } = options ?? {};
    const running = await this.start(args, type === undefined ? rest : { ...rest, input: true });
    if (type !== undefined) {
      await running.type(type);
      await running.handle.endInput();
    }
    return running.result();
  }

  remove(): Promise<void> {
    return this.machine.remove(this.spec.id);
  }
}

/** A program that runs, and everything that it has written. */
export class Running {
  readonly handle: ProcessHandle;
  readonly #stdout: Uint8Array[] = [];
  readonly #stderr: Uint8Array[] = [];
  readonly #finished: Promise<void>;
  /** Output that `shows` has not passed yet. */
  #unseen = '';
  readonly #decoder = new TextDecoder();

  constructor(handle: ProcessHandle) {
    this.handle = handle;
    this.#finished = this.#collect();
    this.#finished.catch(() => {});
  }

  async #collect(): Promise<void> {
    for (let output; (output = await this.handle.output()); ) {
      (output.stream === 'stdout' ? this.#stdout : this.#stderr).push(output.data);
      this.#unseen += this.#decoder.decode(output.data, { stream: true });
    }
  }

  type(text: string): Promise<void> {
    return this.handle.input(encode(text));
  }

  /** Waits for some text, and returns what came before it. */
  async shows(text: string, seconds?: number): Promise<string> {
    try {
      await until(() => this.#unseen.includes(text), '', seconds);
    } catch {
      throw new Error(`"${text}" does not appear. The output:\n${this.#unseen}`);
    }
    const at = this.#unseen.indexOf(text);
    const before = this.#unseen.slice(0, at);
    this.#unseen = this.#unseen.slice(at + text.length);
    return before;
  }

  async result(): Promise<Result> {
    await this.#finished;
    const { code } = await this.handle.exit();
    return { code, stdout: decode(this.#stdout), stderr: decode(this.#stderr) };
  }
}
