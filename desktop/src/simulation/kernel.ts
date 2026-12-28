// Containers, their processes and the connections between them, and what happens
// to all of them, for the live view.

import type { ConnectionEnd, MachineConnection, MachineEvent } from '@cauldron/api-client';
import { createConnection, StubGossamer } from '../../../machine/src/gossamer-stub.ts';
import { NetworkError, type Connection, type ConnectOptions, type Endpoint } from '../../../machine/src/gossamer.ts';
import { RuntimeError, type ContainerSpec, type Exit, type LivePicture, type ProcessHandle, type Program, type Traffic } from '../../../machine/src/types.ts';
import type { Clock, Random } from './clock.ts';
import { absolute, file, Files, folder, link, LiveTree, split, Tree, type FileNode, type FolderNode, type MountPoint } from './files.ts';
import { Outside } from './outside.ts';
import { EngineOutput, Pipe, Terminal, TextInput } from './pipes.ts';
import { Process, SIGNALS, type Main, type ProcessOptions, type User } from './process.ts';
import type { Repositories } from './programs/git.ts';

/** Finds the function that plays a program. `file` is what is at `path`. */
export type Programs = (path: string, args: string[], container: Container, file: FileNode) => Main | null;

/** An event without its time. `Omit` alone would mix up the kinds. */
type News = MachineEvent extends infer E ? (E extends unknown ? Omit<E, 'time'> : never) : never;

export interface KernelOptions {
  clock: Clock;
  random: Random;
  programs: Programs;
  cpus: number;
  memory: number;
  repositories?: Repositories;
}

/** What the kernel itself needs. */
const KERNEL_MEMORY = 58 * 1024 * 1024;
/** What does not change about a connection, except for the times. */
type ConnectionParts = Pick<MachineConnection, 'protocol' | 'client' | 'server' | 'published' | 'through'>;

type Carrier = MachineConnection['through'];

/** Remembers what carries the connections from outside. */
class Network extends StubGossamer {
  readonly #carriers = new Map<string, Carrier>();
  #port = 60_000;

  override connect(container: string, port: number, options: ConnectOptions & { through?: Carrier } = {}): Promise<Connection> {
    const from = options.from ?? { address: this.names.connections(container)[0]?.gateway ?? '127.0.0.1', port: ++this.#port };
    if (options.through) this.#carriers.set(endpointKey(from), options.through);
    return super.connect(container, port, { ...options, from });
  }

  /** For a connection that has just arrived. */
  carrierOf(from: Endpoint): Carrier {
    const key = endpointKey(from);
    const carrier = this.#carriers.get(key) ?? null;
    this.#carriers.delete(key);
    return carrier;
  }
}

/** Events and ended connections that wait for slow readers. */
const MAX_KEPT = 5000;

export class Kernel {
  readonly clock: Clock;
  readonly random: Random;
  readonly programs: Programs;
  readonly cpus: number;
  readonly memory: number;
  /** What `git clone` finds. */
  readonly repositories: Repositories;
  readonly network = new Network();
  readonly outside = new Outside(this.network);
  readonly started: number;
  readonly containers = new Map<string, Container>();
  readonly volumes = new Map<string, Tree>();
  /** All that are open. */
  readonly connections = new Map<number, MachineConnection>();
  /** For readers who come back now and then, with ascending numbers. */
  #log: { number: number; event?: MachineEvent; closed?: MachineConnection }[] = [];
  #lastNumber = 0;
  #lastConnection = 0;
  #lastPort: number;
  /** One end of each connection that is open. */
  readonly #open = new Map<MachineConnection, Connection>();
  /** Who is at the other end of a connection that arrives, by address and port. */
  readonly #dialing = new Map<string, ConnectionEnd>();

  constructor({ clock, random, programs, cpus, memory, repositories = {} }: KernelOptions) {
    this.clock = clock;
    this.random = random;
    this.programs = programs;
    this.cpus = cpus;
    this.memory = memory;
    this.repositories = repositories;
    this.started = clock.now();
    this.#lastPort = random.integer(33_000, 50_000);
  }

  container(id: string): Container {
    const container = this.containers.get(id);
    if (!container) throw new RuntimeError('failed', 'There is no such container');
    return container;
  }

  volume(name: string): Tree {
    let volume = this.volumes.get(name);
    if (!volume) this.volumes.set(name, (volume = new Tree(folder([], { modified: this.clock.now() }))));
    return volume;
  }

  // --- What happens ----------------------------------------------------------------

  report(news: News): void {
    this.#remember({ event: { ...news, time: this.clock.now() } as MachineEvent });
  }

  /** A connection that a program in a container has accepted. */
  accepted(connection: Connection, process: Process, protocol: 'tcp' | 'unix'): MachineConnection {
    const { container } = process;
    const key = endpointKey(connection.remote);
    const { address, port } = connection.remote;
    const known = this.#dialing.get(key);
    this.#dialing.delete(key);
    const through = this.network.carrierOf(connection.remote);
    const published = known ? null : (container.spec.ports.find((other) => other.protocol === 'tcp' && other.containerPort === connection.local.port)?.hostPort ?? null);
    return this.#add(connection, {
      protocol,
      client: known ?? { container: null, pid: null, address, port, name: null },
      server: { container: container.id, pid: process.pid, ...connection.local, name: null },
      published,
      through,
    });
  }

  async connect(process: Process, address: string, port: number): Promise<{ connection: Connection; record?: MachineConnection }> {
    const { container } = process;
    const { id } = container;
    const target = this.network.containerAt(id, address);
    const end = (from: Endpoint): ConnectionEnd => ({ container: id, pid: process.pid, ...from, name: null });
    const server: ConnectionEnd = { container: target ?? null, pid: null, address, port, name: target ? null : (this.network.names.remembered(id, address) ?? null) };
    const from = { address: target ? this.#addressTowards(id, target, address) : address, port: ++this.#lastPort };
    try {
      if (!target) {
        const connection = await this.network.program(id).connect(address, port);
        return { connection, record: this.#add(connection, { protocol: 'tcp', client: end(connection.local), server, published: null, through: this.outside.carrier }) };
      }
      this.#dialing.set(endpointKey(from), end(from));
      return { connection: this.network.reach(target, address, port, from) };
    } catch (error) {
      this.#dialing.delete(endpointKey(from));
      if (error instanceof NetworkError) this.#refused({ protocol: 'tcp', client: end(from), server, published: null, through: null }, error.code);
      throw error;
    }
  }

  /** It shows up once, as one that has ended already. */
  #refused(parts: ConnectionParts, error: string): void {
    const now = this.clock.now();
    this.#remember({ closed: { id: ++this.#lastConnection, ...parts, opened: now, closed: now, error, sent: 0, received: 0, sentAt: null, receivedAt: null } });
  }

  connectUnix(process: Process, path: string): Connection {
    const { container, pid } = process;
    const accept = container.sockets.get(path);
    if (!accept) throw new NetworkError('ECONNREFUSED', container.files.look(path) ? 'Connection refused' : 'No such file or directory');
    // The port only tells connections apart. It does not show anywhere.
    const from = { address: path, port: ++this.#lastPort };
    this.#dialing.set(endpointKey(from), { container: container.id, pid, address: path, port: 0, name: null });
    const [here, there] = createConnection(from, { address: path, port: 0 });
    queueMicrotask(() => accept(there));
    return here;
  }

  count(record: MachineConnection, direction: 'sent' | 'received', bytes: number): void {
    record[direction] += bytes;
    record[`${direction}At`] = this.clock.now();
    if (record.protocol === 'unix') return;
    for (const end of [record.client, record.server]) {
      if (end.container) this.containers.get(end.container)?.countTraffic(end.address, (end === record.client) === (direction === 'sent') ? 'sent' : 'received', bytes);
    }
  }

  /** The programs at both ends get ECONNRESET. */
  breakConnections(which: (record: MachineConnection) => boolean): void {
    for (const [record, connection] of [...this.#open]) if (which(record)) connection.reset();
  }

  // --- Who wants to know -------------------------------------------------------------

  /** What has happened after the look whose `next` was `after`. */
  newsSince(after = this.#lastNumber): Pick<LivePicture, 'events' | 'missed' | 'next'> & { ended: MachineConnection[] } {
    const news = this.#log.filter(({ number }) => number > after);
    return {
      events: news.flatMap(({ event }) => event ?? []),
      ended: news.flatMap(({ closed }) => closed ?? []),
      missed: this.#lastNumber - Math.min(after, this.#lastNumber) - news.length,
      next: this.#lastNumber,
    };
  }

  get memoryInUse(): number {
    let used = KERNEL_MEMORY;
    for (const container of this.containers.values()) used += container.memoryInUse;
    return used;
  }

  // -----------------------------------------------------------------------------------

  #add(connection: Connection, parts: ConnectionParts): MachineConnection {
    const record: MachineConnection = { id: ++this.#lastConnection, ...parts, opened: this.clock.now(), closed: null, error: null, sent: 0, received: 0, sentAt: null, receivedAt: null };
    this.connections.set(record.id, record);
    this.#open.set(record, connection);
    void connection.closed.then(() => {
      record.closed = this.clock.now();
      this.connections.delete(record.id);
      this.#open.delete(record);
      this.#remember({ closed: record });
    });
    return record;
  }

  #remember(entry: { event?: MachineEvent; closed?: MachineConnection }): void {
    this.#log.push({ number: ++this.#lastNumber, ...entry });
    if (this.#log.length > MAX_KEPT) this.#log = this.#log.slice(-MAX_KEPT / 2);
  }

  /** A container has an address in each of its networks. The other one sees the one of the network that both are in. */
  #addressTowards(id: string, target: string, address: string): string {
    if (id === target) return address;
    const { names } = this.network;
    const network = names.connections(target).find((connection) => connection.address === address)?.network;
    return names.connections(id).find((connection) => connection.network === network)?.address ?? address;
  }
}

const endpointKey = ({ address, port }: Endpoint) => `${address} ${port}`;

export class Container {
  readonly kernel: Kernel;
  readonly id: string;
  spec: ContainerSpec;
  /** The files of its image. */
  readonly image: FolderNode;
  readonly files: Files;
  readonly processes = new Map<number, Process>();
  /** Programs that wait for connections on a socket file. */
  readonly sockets = new Map<string, (connection: Connection) => void>();
  /** Resolves when it goes on. */
  paused: PromiseWithResolvers<void> | null = null;
  nextPid = 1;
  main: Process | null = null;
  readonly #traffic = new Map<string, { received: Traffic; sent: Traffic }>();
  #cpuOfEnded = 0;
  /** What programs need while nothing happens, for as long as they are held. */
  readonly #idle = new Map<Process, number>();

  constructor(kernel: Kernel, spec: ContainerSpec, image: FolderNode) {
    this.kernel = kernel;
    this.id = spec.id;
    this.spec = spec;
    this.image = image;
    this.files = new Files(new Tree(image), () => kernel.clock.now());
    this.#mountVolumes();
  }

  get isRunning(): boolean {
    return this.main !== null;
  }

  /** CPU time of all its processes, also of those that have ended, in milliseconds. */
  get cpu(): number {
    return [...this.processes.values()].reduce((sum, process) => sum + process.cpu, this.#cpuOfEnded);
  }

  get memoryInUse(): number {
    return [...this.processes.values()].reduce((sum, process) => sum + process.memoryInUse, 0);
  }

  get networks(): { network: string; received: Traffic; sent: Traffic }[] {
    return this.spec.networks.map(({ network, address }) => ({ network, ...this.#trafficOf(address) }));
  }

  /** Holds all programs, or lets them go on. */
  hold(): void {
    this.paused ??= Promise.withResolvers();
    for (const process of this.processes.values()) {
      this.#idle.set(process, process.idle);
      process.idle = 0;
    }
  }

  goOn(): void {
    for (const [process, share] of this.#idle) process.idle = share;
    this.#idle.clear();
    this.paused?.resolve();
    this.paused = null;
  }

  countTraffic(address: string, direction: 'sent' | 'received', bytes: number): void {
    const traffic = this.#trafficOf(address)[direction];
    traffic.bytes += bytes + 66;
    traffic.packets += Math.ceil(bytes / 1448);
  }

  // --- Starting ----------------------------------------------------------------------

  start(spec: ContainerSpec): ProcessHandle {
    this.spec = spec;
    this.#mountVolumes();
    this.#mountSystem();
    this.nextPid = 1;
    this.#cpuOfEnded = 0;
    this.#traffic.clear();
    this.kernel.network.addContainer(this.id, spec.networks);
    try {
      const { process, handle } = this.launch(spec.program, spec.init);
      this.main = process;
      return handle;
    } catch (error) {
      this.#stopped();
      throw error;
    }
  }

  /** Starts a program for the engine. With `init`, a small program that passes on signals becomes its parent. */
  launch(program: Program, init = false): { process: Process; handle: ProcessHandle } {
    const user = this.findUser(program.user);
    const env = Object.fromEntries(program.env.map((entry) => [entry.split('=')[0]!, entry.slice(entry.indexOf('=') + 1)]));
    env.HOME ??= user.home;
    if (program.terminal) env.TERM ??= 'xterm';
    this.files.makeFolder(program.workingDir || '/', { parents: true });
    const cwd = this.files.real(program.workingDir || '/');
    this.findProgram(program.args, env, cwd);

    const output = new EngineOutput();
    const terminal = program.terminal && new Terminal(program.terminal, output.stdout);
    const pipe = !terminal && program.input ? new Pipe() : null;
    pipe?.open();
    const process = this.addProcess({
      parent: 0,
      user,
      env,
      cwd,
      stdin: terminal ?? pipe ?? new TextInput(),
      stdout: terminal ?? output.stdout,
      stderr: terminal ?? output.stderr,
    });
    if (terminal) terminal.onInterrupt = () => process.signal(SIGNALS.INT!);
    void process.exit.then(() => pipe?.break());
    process.run(init ? initProgram(program.args) : (process) => process.exec(program.args));
    return { process, handle: new Handle(process, output, terminal, pipe) };
  }

  addProcess(options: ProcessOptions): Process {
    const process = new Process(this, this.nextPid++, options);
    this.processes.set(process.pid, process);
    this.kernel.report({ type: 'fork', container: this.id, pid: process.pid, parent: options.parent });
    return process;
  }

  processEnded(process: Process, code: number): void {
    this.processes.delete(process.pid);
    this.#cpuOfEnded += process.cpu;
    this.kernel.report({ type: 'exit', container: this.id, pid: process.pid, code });
    for (const child of this.processes.values()) if (child.parent === process.pid) child.parent = 1;
    if (process === this.main) this.#stopped();
  }

  /** Looks for a program as `execvp` does. The errors are those of Docker. */
  findProgram(args: string[], env: Record<string, string>, cwd: string): { name: string; main: Main; args: string[] } {
    const wanted = args[0] ?? '';
    let path = absolute(cwd, wanted);
    if (!wanted.includes('/')) {
      const found = (env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin')
        .split(':')
        .map((folder) => `${folder}/${wanted}`)
        .find((path) => isProgram(this.files.look(path)));
      if (!found) throw new RuntimeError('programNotFound', `exec: ${JSON.stringify(wanted)}: executable file not found in $PATH`);
      path = found;
    }
    const node = this.files.look(path);
    if (!node) throw new RuntimeError('programNotFound', `exec: ${JSON.stringify(wanted)}: stat ${wanted}: no such file or directory`);
    if (node.type === 'directory') throw new RuntimeError('cannotRun', `exec: ${JSON.stringify(wanted)}: is a directory`);
    if (!isProgram(node)) throw new RuntimeError('cannotRun', `exec: ${JSON.stringify(wanted)}: permission denied`);
    const name = path.slice(path.lastIndexOf('/') + 1).slice(0, 15);
    this.files.load(node);
    const main = this.kernel.programs(path, args, this, node);
    if (main) return { name, main, args };
    const interpreter = node.data && /^#! ?(\S+)(?: (\S+))?/.exec(new TextDecoder().decode(node.data.subarray(0, 200)));
    if (interpreter) {
      const [, program = '', argument] = interpreter;
      const start = program.endsWith('/env') && argument ? [argument] : [program, ...(argument ? [argument] : [])];
      return { ...this.findProgram([...start, path, ...args.slice(1)], env, cwd), name };
    }
    throw new RuntimeError('cannotRun', `exec: ${JSON.stringify(wanted)}: the stand-in for the machine cannot run this program`);
  }

  /** `user`, `user:group` or numbers. */
  findUser(text: string): User {
    const [userPart = '', groupPart] = text.split(':');
    const lines = (path: string) => (this.files.look(path) ? this.files.readText(path) : '').split('\n').map((line) => line.split(':'));
    const isNumber = /^\d+$/.test(userPart);
    const entry = lines('/etc/passwd').find(([name, , uid]) => (userPart === '' ? uid === '0' : isNumber ? uid === userPart : name === userPart));
    if (!entry && !isNumber && userPart !== '') throw new RuntimeError('failed', `unable to find user ${userPart}: no matching entries in passwd file`);
    const group = groupPart === undefined || /^\d+$/.test(groupPart) ? groupPart : lines('/etc/group').find(([name]) => name === groupPart)?.[2];
    if (groupPart !== undefined && group === undefined) throw new RuntimeError('failed', `unable to find group ${groupPart}: no matching entries in group file`);
    const uid = Number(entry?.[2] ?? (userPart || 0));
    return { uid, gid: Number(group ?? entry?.[3] ?? 0), name: entry?.[0] ?? (uid === 0 ? 'root' : String(uid)), home: entry?.[5] ?? '/' };
  }

  // -------------------------------------------------------------------------------------

  #stopped(): void {
    this.main = null;
    this.paused?.resolve();
    this.paused = null;
    for (const process of [...this.processes.values()]) process.end(128 + SIGNALS.KILL!);
    this.kernel.network.removeContainer(this.id);
    this.kernel.outside.end(this.id);
    this.files.mounts = this.files.mounts.filter(({ tree }) => !(tree instanceof LiveTree) && tree !== this.#devices);
  }

  #trafficOf(address: string) {
    let traffic = this.#traffic.get(address);
    if (!traffic) this.#traffic.set(address, (traffic = { received: { bytes: 0, packets: 0 }, sent: { bytes: 0, packets: 0 } }));
    return traffic;
  }

  /** What is there even while the container does not run. */
  #mountVolumes(): void {
    const mounts: MountPoint[] = [];
    const { files, spec } = this;
    files.mounts = mounts;
    for (const mount of spec.mounts) {
      if (mount.type === 'api' || mount.type === 'sshAgent') continue;
      if (mount.type === 'image') throw new RuntimeError('failed', 'The stand-in for the machine cannot mount images');
      const at = split(mount.target);
      const { readOnly } = mount;
      if (mount.type === 'tmpfs') {
        const tree = new Tree(folder([], { mode: mount.mode ?? 0o1777, uid: mount.uid ?? 0, gid: mount.gid ?? 0, modified: this.kernel.clock.now() }));
        this.#addMount({ at, tree, from: [], readOnly, name: 'tmpfs' });
        continue;
      }
      const tree = this.kernel.volume(mount.name);
      const old = files.look(mount.target);
      // Only `create` does this in the engine's view. Here a volume can also be empty after a reload.
      if (mount.copy && old?.type === 'directory' && tree.root.type === 'directory' && tree.root.entries.size === 0) tree.root = old;
      this.#addMount({ at, tree, from: split(mount.subpath ?? ''), readOnly, name: '/dev/vdb1' });
    }
    const provided = new Tree(folder());
    for (const { path, text } of spec.files) {
      const at = split(path);
      const name = at.join('-');
      provided.set([name], file(text, { modified: this.kernel.clock.now() }), 0);
      this.#addMount({ at, tree: provided, from: [name], readOnly: false, name: '/dev/vdb1' });
    }
  }

  /** The place for a mount is created in the container if it is missing, as in Docker. */
  #addMount(mount: MountPoint): void {
    const source = mount.tree.get(mount.from);
    const target = `/${mount.at.join('/')}`;
    const above = `/${mount.at.slice(0, -1).join('/')}`;
    if (!this.files.look(target)) {
      this.files.makeFolder(above, { parents: true });
      if (source && source.type !== 'directory') this.files.write(target, '');
      else this.files.makeFolder(target);
    }
    this.files.mounts.push({ ...mount, at: split(this.files.real(target)) });
  }

  #devices: Tree | null = null;

  /** /proc, /dev and /sys. Only a running container has them. */
  #mountSystem(): void {
    for (const mount of this.spec.mounts) {
      if (mount.type === 'volume' && mount.subpath && !this.kernel.volume(mount.name).get(split(mount.subpath))) {
        throw new RuntimeError('failed', `cannot access path ${mount.subpath} in the volume ${mount.name}: no such file or directory`);
      }
    }
    const now = this.kernel.clock.now();
    const device = { type: 'device', mode: 0o666, uid: 0, gid: 0, modified: now } as const;
    this.#devices = new Tree(
      folder(
        [
          ...['full', 'null', 'random', 'tty', 'urandom', 'zero'].map((name): [string, typeof device] => [name, device]),
          ['fd', link('/proc/self/fd', { modified: now })],
          ['pts', folder([], { modified: now })],
          ['shm', folder([], { mode: 0o1777, modified: now })],
          ['stderr', link('/proc/self/fd/2', { modified: now })],
          ['stdin', link('/proc/self/fd/0', { modified: now })],
          ['stdout', link('/proc/self/fd/1', { modified: now })],
        ],
        { modified: now },
      ),
    );
    const system: [string, Tree, string][] = [
      ['proc', new LiveTree(() => this.#describeProcesses()), 'proc'],
      ['dev', this.#devices, 'tmpfs'],
      ['sys', new LiveTree(() => this.#describeSystem()), 'sysfs'],
    ];
    const mounts = system.map(([at, tree, name]) => ({ at: [at], tree, from: [], readOnly: name === 'sysfs', name }));
    // Volumes can be inside of these.
    this.files.mounts.unshift(...mounts);
  }

  #describeProcesses(): FolderNode {
    const { kernel } = this;
    const modified = kernel.clock.now();
    const text = (value: string) => file(value, { mode: 0o444, modified });
    const kilobytes = (bytes: number) => `${Math.round(bytes / 1024)} kB`.padStart(15);
    const seconds = (modified - kernel.started) / 1000;
    const total = kernel.memory;
    const free = total - kernel.memoryInUse;
    return folder(
      [
        ...[...this.processes.values()].map((process): [string, FolderNode] => [
          String(process.pid),
          folder(
            [
              ['cmdline', text(process.args.map((arg) => `${arg}\0`).join(''))],
              ['comm', text(`${process.name}\n`)],
              ['environ', text(Object.entries(process.env).map(([name, value]) => `${name}=${value}\0`).join(''))],
              ['status', text(`Name:\t${process.name}\nState:\t${process.state === 'running' ? 'R (running)' : 'S (sleeping)'}\nPid:\t${process.pid}\nPPid:\t${process.parent}\nUid:\t${process.user.uid}\nVmRSS:\t${kilobytes(process.memoryInUse)}\nThreads:\t${process.threads}\n`)],
            ],
            { mode: 0o555, uid: process.user.uid, gid: process.user.gid, modified: process.started },
          ),
        ]),
        ['cpuinfo', text(Array.from({ length: kernel.cpus }, (_, i) => `processor\t: ${i}\nBogoMIPS\t: 48.00\nCPU architecture: 8\n\n`).join(''))],
        ['loadavg', text(`0.08 0.03 0.01 1/${this.processes.size} ${this.nextPid}\n`)],
        ['meminfo', text(`MemTotal:${kilobytes(total)}\nMemFree:${kilobytes(free)}\nMemAvailable:${kilobytes(free)}\n`)],
        ['uptime', text(`${seconds.toFixed(2)} ${(seconds * kernel.cpus * 0.98).toFixed(2)}\n`)],
        ['version', text(`Linux version ${KERNEL_VERSION} (cauldron) #1 SMP\n`)],
      ],
      { mode: 0o555, modified },
    );
  }

  #describeSystem(): FolderNode {
    const { memory, nanoCpus } = this.spec.limits;
    const modified = this.kernel.clock.now();
    const group = folder([
      ['cpu.max', file(`${nanoCpus ? Math.round(nanoCpus / 1e4) : 'max'} 100000\n`, { modified })],
      ['memory.current', file(`${this.memoryInUse}\n`, { modified })],
      ['memory.max', file(`${memory ?? 'max'}\n`, { modified })],
      ['pids.current', file(`${this.processes.size}\n`, { modified })],
    ], { modified });
    return folder([['fs', folder([['cgroup', group]], { modified })]], { mode: 0o555, modified });
  }
}

export const KERNEL_VERSION = '6.12.0-cauldron';

function isProgram(node: ReturnType<Files['look']>): node is FileNode {
  return node?.type === 'file' && (node.mode & 0o111) !== 0;
}

/** Process 1 with `docker run --init`. */
const initProgram = (args: string[]): Main => async (init) => {
  init.name = 'docker-init';
  init.args = ['/sbin/docker-init', '--', ...args];
  init.command = init.args.join(' ');
  init.memory = 570_000;
  init.container.kernel.report({ type: 'exec', container: init.container.id, pid: init.pid, name: init.name, command: init.command });
  // The runtime itself was a process in the container for a moment.
  init.container.nextPid = 7;
  const child = init.spawn(args);
  for (const [name, signal] of Object.entries(SIGNALS)) if (name !== 'CHLD') init.on([name], () => child.signal(signal));
  return init.wait(child.exit);
};

/** What the engine holds of a process. */
class Handle implements ProcessHandle {
  readonly pid: number;
  readonly #process: Process;
  readonly #output: EngineOutput;
  readonly #terminal: Terminal | null;
  readonly #pipe: Pipe | null;

  constructor(process: Process, output: EngineOutput, terminal: Terminal | null, pipe: Pipe | null) {
    this.pid = process.pid;
    this.#process = process;
    this.#output = output;
    this.#terminal = terminal;
    this.#pipe = pipe;
  }

  output() {
    return this.#output.next();
  }

  async input(data: Uint8Array): Promise<void> {
    // What nobody reads is thrown away.
    await (this.#terminal?.type(data) ?? this.#pipe?.write(data))?.catch(() => {});
  }

  async endInput(): Promise<void> {
    this.#terminal?.end();
    this.#pipe?.close();
  }

  async signal(signal: number): Promise<void> {
    this.#process.signal(signal);
  }

  async resize(size: { width: number; height: number }): Promise<void> {
    if (!this.#terminal) return;
    this.#terminal.size = size;
    this.#process.signal(SIGNALS.WINCH!);
  }

  async exit(): Promise<Exit> {
    return { code: await this.#process.exit, outOfMemory: false };
  }
}
