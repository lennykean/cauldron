// The machine, for whoever wants to run containers: the engine, the CLI, tests.
//
// This side only passes messages to the kernel thread. A page may not sleep, and a
// lock in the kernel can make its caller sleep, so kernel code never runs here.

import { platform } from '#platform';
import { type BuildIdentity, CheckpointError, type CheckpointFailureStatus, computeBuildIdentity } from './checkpoint-format.ts';
import { probeCheckpoint as probeCheckpointFolder } from './checkpoint-store.ts';
import type { DiskStamp } from './disk-generation.ts';
import type { Folder } from './images/host.ts';
import { NO_START } from './patience.ts';
import type { ListeningPort, LocalConnection, SocketFile, SocketFileOptions } from './gossamer.ts';
import type { MachineOptions, Statistics } from './kernel-thread.ts';
import type { Everything } from './list.ts';
import { wrapPort } from './platform.ts';
import { Caller } from './rpc.ts';
import { download } from './download.ts';
import type { Started } from './containers.ts';
import type { NewFile } from './files.ts';
import type { MomentInfo } from './moments.ts';
import type { BridgeAddress, BridgeState } from './network.ts';
import type { OpenPort, PortProblem, RequestedPort } from './open-ports.ts';
import type { Refusal } from './outside.ts';
import type { PreviewPlace } from './previews.ts';
import type {
  BeginCheckpointOptions,
  Bytes,
  CheckpointProbe,
  Client,
  ContainerSpec,
  Exit,
  FileChange,
  FileEdit,
  FileInfo,
  FolderEntry,
  Limits,
  LivePicture,
  MachineInfo,
  MachineLimits,
  Mount,
  NetworkConnection,
  Place,
  PortConnection,
  PreparedCheckpoint,
  ProbeCheckpointOptions,
  ProcessHandle,
  ProcessInfo,
  Program,
  Rescued,
  RestoreCheckpointOptions,
  RestoredCheckpoint,
  RuntimeHost,
  SaveCheckpointOptions,
  SavedCheckpoint,
  ServerPlace,
  SocketServer,
  TerminalSize,
  Usage,
  WebFile,
  Space,
  Stored,
} from './types.ts';

export { CheckpointError, computeBuildIdentity };

/**
 * Probes the latest committed durable checkpoint for `folder` without starting a `Machine`.
 * Computes the current build identity automatically when `engineFormatVersion`, `engineBuild`,
 * or `base` is provided (or uses an explicit `build`).
 */
export async function probeCheckpoint(
  folder: Folder,
  options: {
    build?: BuildIdentity;
    base?: string;
    hasEmulators?: boolean;
    engineFormatVersion?: number;
    engineBuild?: string;
    disk?: DiskStamp;
    verifyPayload?: boolean;
  } = {},
): Promise<CheckpointProbe> {
  let build = options.build;
  if (!build && (options.engineFormatVersion !== undefined || options.engineBuild !== undefined || options.base !== undefined)) {
    const base = options.base ?? import.meta.url;
    const hasEmulators =
      options.hasEmulators ??
      (await platform.read(platform.wasmFile('emulator', base)).then(
        () => true,
        () => false,
      ));
    build = await computeBuildIdentity(platform, base, hasEmulators, {
      engineFormatVersion: options.engineFormatVersion,
      engine: options.engineBuild,
    });
  }
  return probeCheckpointFolder(folder, { build, disk: options.disk, verifyPayload: options.verifyPayload });
}
export type { MachineOptions, Statistics } from './kernel-thread.ts';
export type { Everything, ProcessState, ThreadState } from './list.ts';
export type { MomentInfo } from './moments.ts';
export type { BridgeAddress, BridgeState } from './network.ts';
export type { OpenPort, PortProblem, RequestedPort } from './open-ports.ts';
export type { Refusal } from './outside.ts';
export type { PreviewPlace } from './previews.ts';
export * from './types.ts';

/** What the machine tells without being asked. */
export interface MachineEvents {
  /** Something that a developer should see, such as why there is no room for a program. */
  onLog?(text: string): void;
  /** A program did something wrong, such as using an address that does not exist. Gets a stack trace. */
  onBroken?(text: string): void;
  /** For --strace. See strace.ts. */
  onTrace?(event: unknown): void;
  /** The memory of every new process, for tests that look inside. */
  onMemory?(memory: WebAssembly.Memory): void;
  /** A program could not reach something outside, and the user can do something about it. */
  onRefused?(refusal: Refusal): void;
  /** The ports that programs in this container wait on have changed. `listening` has them. */
  onPorts?(container: string): void;
  /** TCP ports for Preview, and current failures to publish TCP or UDP ports on this PC. */
  onOpenPorts?(ports: OpenPort[], problems: PortProblem[]): void;
  /** cauldron-bridge was found or lost. Null if `useBridge(null)` has let go of it. */
  onBridge?(state: BridgeState | null): void;
}

/** A program has connected to a socket that `openSocket` opened. */
export interface SocketConnection extends PortConnection {
  /** Who it is, with the numbers in the container. */
  program: LocalConnection['program'];
}

/** Somebody here whom programs in a container can reach. */
interface Server {
  accept(connection: SocketConnection): void;
  onEnd?(): void;
}

export class Machine implements RuntimeHost {
  readonly #caller: Caller;
  readonly #terminate: () => void;
  readonly #broken = Promise.withResolvers<never>();
  readonly #sockets = new Map<number, Server>();
  #nextSocket = 1;
  /** Programs that have connected to a mount with the type `api`, and that nobody has asked for yet. */
  readonly #clients: Client[] = [];
  #nextClient: PromiseWithResolvers<Client> | null = null;
  /** Leads to the files worker, once somebody needs it. */
  #files: Promise<Caller> | null = null;

  /** Rejects when the kernel breaks. Then all containers are gone. */
  readonly broken: Promise<never> = this.#broken.promise;

  static async start(options: MachineOptions & MachineEvents = {}): Promise<Machine> {
    const { onLog = platform.log, onBroken, onTrace, onMemory, onRefused, onPorts, onOpenPorts, onBridge, ...forThread } = options;
    const ready = Promise.withResolvers<void>();
    const machine = new Machine(options.base, {
      ready: () => ready.resolve(),
      log: onLog,
      broken: (text) => onBroken!(text),
      trace: (event) => onTrace?.(event),
      memory: (memory) => onMemory!(memory),
      refused: (refusal) => onRefused?.(refusal),
      ports: (container) => onPorts?.(container),
      open: ({ ports, problems }) => onOpenPorts?.(ports, problems),
      bridge: (state) => onBridge?.(state),
      connection: ({ socket, ...connection }) => machine.#sockets.get(socket)?.accept(connection),
      closed: (socket) => machine.#closed(socket),
      client: (client) => machine.#meet(client),
      panic: (text: string) => machine.#break(new Error(text === NO_START ? text : `The kernel broke: ${text}`)),
    }, { ...forThread, watchBroken: Boolean(onBroken), watchMemory: Boolean(onMemory) });
    await Promise.race([ready.promise, machine.broken]);
    return machine;
  }

  private constructor(base: string | undefined, news: Record<string, (value: any) => void>, options: MachineOptions) {
    const thread = platform.startWorker('kernel-thread', { name: 'kernel', base });
    this.#caller = new Caller(thread, (name, value) => news[name](value));
    this.#terminate = () => thread.terminate();
    this.broken.catch(() => {}); // Not everybody looks at it.
    thread.onError((error) => this.#break(error));
    thread.post(options);
  }

  #break(error: Error): void {
    this.#broken.reject(error);
    this.#caller.fail(error);
    this.#files?.then((files) => files.fail(error), () => {});
    this.#terminate();
  }

  /** Makes files safe, and then ends everything at once. */
  async stop(): Promise<void> {
    await this.#caller.call('stop').catch(() => {});
    this.#break(new Error('The machine was stopped'));
  }

  async info(): Promise<MachineInfo> {
    return this.#caller.call('info');
  }

  machineLimits(): Promise<MachineLimits> {
    return this.#caller.call('machineLimits');
  }

  setMachineLimits(limits: MachineLimits | null): Promise<boolean> {
    return this.#caller.call('setMachineLimits', limits);
  }

  /**
   * `archive` is a tar file with everything at `/`, for containers without an image
   * store. It is not copied, so it is empty for the caller afterwards.
   */
  async create(container: ContainerSpec, archive?: Uint8Array): Promise<void> {
    const transfer = archive?.buffer instanceof ArrayBuffer ? [archive.buffer] : [];
    await this.#caller.callAndGive(transfer, 'create', container, archive);
  }

  #meet(client: Client): void {
    if (!this.#nextClient) return void this.#clients.push(client);
    this.#nextClient.resolve(client);
    this.#nextClient = null;
  }

  async nextClient(): Promise<Client> {
    const client = this.#clients.shift();
    if (client) return client;
    this.#nextClient ??= Promise.withResolvers();
    return this.#nextClient.promise;
  }

  async start(container: ContainerSpec): Promise<ProcessHandle> {
    return new RemoteProcess(this.#caller, await this.#caller.call('start', container));
  }

  async exec(container: string, program: Program): Promise<ProcessHandle> {
    return new RemoteProcess(this.#caller, await this.#caller.call('exec', container, program));
  }

  /** Reattaches a handle to a process that survived a checkpoint restore. */
  async program(run: number, pid: number): Promise<ProcessHandle> {
    return new RemoteProcess(this.#caller, await this.#caller.call('program', run, pid));
  }

  mount(container: string, mount: Mount): Promise<void> {
    return this.#caller.call('mount', container, mount);
  }

  unmount(container: string, target: string): Promise<void> {
    return this.#caller.call('unmount', container, target);
  }

  remove(container: string): Promise<void> {
    return this.#caller.call('remove', container);
  }

  removeVolume(volume: string): Promise<void> {
    return this.#caller.call('removeVolume', volume);
  }

  copyFiles(from: Place, to: Place): Promise<void> {
    return this.#caller.call('copyFiles', from, to);
  }

  sealVolume(volume: string, key: Uint8Array | null): Promise<void> {
    return this.#caller.call('sealVolume', volume, key);
  }

  rescueVolume(from: string, to: string): Promise<Rescued> {
    return this.#caller.call('rescueVolume', from, to);
  }

  stored(): Promise<Stored[] | null> {
    return this.#caller.call('stored');
  }

  setDiskSize(size: number | null): Promise<Space> {
    return this.#caller.call('setDiskSize', size);
  }

  saveAgain(): Promise<Space> {
    return this.#caller.call('saveAgain');
  }

  forgetPrograms(): Promise<void> {
    return this.#caller.call('forgetPrograms');
  }

  storedVolumes(): Promise<string[]> {
    return this.#caller.call('storedVolumes');
  }

  rescueContainer(container: string): Promise<Rescued> {
    return this.#caller.call('rescueContainer', container);
  }

  /** Changes how much the container may use, from now on. */
  update(container: string, limits: Limits): Promise<void> {
    return this.#caller.call('update', container, limits);
  }

  pause(container: string): Promise<void> {
    return this.#caller.call('pause', container);
  }

  unpause(container: string): Promise<void> {
    return this.#caller.call('unpause', container);
  }

  /** The programs that run in a container. */
  processes(container: string): Promise<ProcessInfo[]> {
    return this.#caller.call('processes', container);
  }

  /** What a container has used since it started. */
  usage(container: string): Promise<Usage> {
    return this.#caller.call('usage', container);
  }

  /** Everything that runs, with the news since the answer whose `next` was `after`. */
  live(after?: number): Promise<LivePicture> {
    return this.#caller.call('live', after);
  }

  // --- Network ------------------------------------------------------------------------------

  joinNetwork(container: string, connection: NetworkConnection): Promise<void> {
    return this.#caller.call('joinNetwork', container, connection);
  }

  leaveNetwork(container: string, network: string): Promise<void> {
    return this.#caller.call('leaveNetwork', container, network);
  }

  /** The error has the `code` ECONNREFUSED if no program waits on this port. */
  connect(container: string, port: number, options?: { loopback?: boolean }): Promise<PortConnection> {
    return this.#caller.call('connect', container, port, options);
  }

  /** The same for a port that a container has opened on this PC, as previews reach it. Null if none has this one. */
  connectToPort(hostPort: number): Promise<PortConnection | null> {
    return this.#caller.call('connectToPort', hostPort);
  }

  /** HTTPS for the image store, with DNS and TCP through the bridge. */
  async connectToRegistry(host: string, port: number, signal?: AbortSignal): Promise<PortConnection> {
    if (!signal) return this.#caller.call('connectToRegistry', host, port);
    signal.throwIfAborted();
    // AbortSignals cannot be transferred to the kernel worker.
    const { port1, port2 } = new MessageChannel();
    const abort = () => port1.postMessage(null);
    signal.addEventListener('abort', abort);
    try {
      return await this.#caller.callAndGive<PortConnection>([port2], 'connectToRegistry', host, port, port2);
    } finally {
      signal.removeEventListener('abort', abort);
      port1.close();
    }
  }

  /** The ports that programs in this container wait on. */
  listening(container: string): Promise<ListeningPort[]> {
    return this.#caller.call('listening', container);
  }

  /** Answers the service worker of a preview from now on. `PreviewHost` in preview/host.ts has these channels. */
  servePreview(channel: MessagePort, place: PreviewPlace): Promise<void> {
    return this.#caller.callAndGive([channel], 'servePreview', channel, place);
  }

  /**
   * Turns cauldron-bridge on, or off with null. `onBridge` says whether it answers. Programs that
   * run already use it from then on, and published ports open on the PC.
   */
  useBridge(address: BridgeAddress | null): Promise<void> {
    return this.#caller.call('useBridge', address);
  }

  /**
   * Opens a port of a container in previews and on this PC, whenever something listens there, until `closePort` or until
   * the container is removed. Returns its number: the same one, unless somebody else has that. `ContainerSpec.openPorts`
   * is for all ports of a container.
   */
  openPort(container: string, port: number): Promise<number> {
    return this.#caller.call('openPort', container, port);
  }

  /** What `openPort` has opened in an earlier machine. The containers can come later. */
  openPortsAgain(ports: RequestedPort[]): Promise<void> {
    return this.#caller.call('openPortsAgain', ports);
  }

  closePort(container: string, port: number): Promise<void> {
    return this.#caller.call('closePort', container, port);
  }

  /**
   * Opens a Unix socket at a path in a container, such as /var/run/docker.sock, and calls `accept`
   * for each program that connects to it. `Gossamer.openSocket` has the rules. Best called between
   * `create` and `start`, so that it is there from the beginning. It is not part of a saved moment. `onEnd` is
   * called when it is closed for any reason.
   */
  async openSocket(
    container: string,
    path: string,
    accept: (connection: SocketConnection) => void,
    options?: SocketFileOptions,
    onEnd?: () => void,
  ): Promise<SocketFile> {
    return this.#open({ accept, onEnd }, (number) => this.#caller.call('openSocket', number, container, path, options));
  }

  async #open(server: Server, open: (number: number) => Promise<number | null>): Promise<SocketFile & { port: number | null }> {
    const number = this.#nextSocket++;
    this.#sockets.set(number, server);
    let port: number | null;
    try {
      port = await open(number);
    } catch (error) {
      this.#sockets.delete(number);
      throw error;
    }
    return {
      port,
      close: () => {
        // The machine may be gone, and the socket with it.
        this.#caller.call('closeSocket', number).catch(() => {});
        this.#closed(number);
      },
    };
  }

  #closed(socket: number): void {
    const { onEnd } = this.#sockets.get(socket) ?? {};
    this.#sockets.delete(socket);
    onEnd?.();
  }

  async listen(container: string, place: ServerPlace): Promise<SocketServer> {
    const connections: (PortConnection | null)[] = [];
    let waiting: PromiseWithResolvers<PortConnection | null> | null = null;
    const add = (connection: PortConnection | null) => {
      if (!waiting) return void connections.push(connection);
      waiting.resolve(connection);
      waiting = null;
    };
    const accept = ({ readable, writable }: SocketConnection) => add({ readable, writable });
    const socket = await this.#open({ accept, onEnd: () => add(null) }, (number) => {
      if ('port' in place) return this.#caller.call('waitOnPort', number, container, place.port);
      const { path, ...options } = place;
      return this.#caller.call('openSocket', number, container, path, options);
    });
    return {
      port: socket.port,
      next: async () => {
        // Whoever has seen the end sees it again.
        if (connections.length) return connections[0] && connections.shift()!;
        waiting ??= Promise.withResolvers();
        return waiting.promise;
      },
      close: () => {
        for (const connection of connections.splice(0)) refuse(connection);
        socket.close();
      },
    };
  }

  // --- Files. See `RuntimeHost` for the rules -------------------------------------------------

  /** Calls a method of the files worker. It gets a view that `isBare` if nothing is mounted there. */
  async #withFiles<T = void>(
    place: Place,
    method: string,
    args: unknown[] = [],
    { isBare = false, give = [], other }: { isBare?: boolean; give?: Bytes[]; other?: Place } = {},
  ): Promise<T> {
    this.#files ??= this.#caller.call<MessagePort>('connectToFiles').then((port) => new Caller(wrapPort(port)));
    let files: Caller;
    let view: number;
    try {
      files = await this.#files;
      view = await this.#caller.call('openView', place, isBare);
      if (other) {
        try {
          args.unshift(await this.#caller.call('openView', other, false));
        } catch (error) {
          await files.call('close', view);
          throw error;
        }
      }
    } catch (error) {
      // Whoever sends an archive should not wait for ever.
      for (const stream of give) stream.cancel(error).catch(() => {});
      throw error;
    }
    return files.callAndGive(give, method, view, ...args);
  }

  stat(place: Place, path: string): Promise<FileInfo | null> {
    return this.#withFiles(place, 'stat', [path]);
  }

  listFiles(place: Place, path: string): Promise<FolderEntry[]> {
    return this.#withFiles(place, 'listFiles', [path]);
  }

  readFiles(place: Place, path: string, name: string): Promise<Bytes> {
    // Like Docker, `docker export` leaves out what is in volumes, and `docker cp` does not.
    return this.#withFiles(place, 'readFiles', [path, name], { isBare: path === '/' && name === '' });
  }

  writeFiles(place: Place, path: string, archive: Bytes, options: { keepKind: boolean; rollback?: boolean }): Promise<void> {
    return this.#withFiles(place, 'writeFiles', [path, archive, options], { give: [archive] });
  }

  writeFile(place: Place, path: string, data: Bytes, owner: { uid: number; gid: number }): Promise<void> {
    return this.#withFiles(place, 'writeFile', [path, data, owner], { give: [data] });
  }

  editFiles(place: Place, path: string, edit: FileEdit): Promise<string | null> {
    return this.#withFiles(place, 'editFiles', [path, edit]);
  }

  compareFiles(place: Place, path: string, target: Place, to: string, moving = false): Promise<'same' | 'overlap' | 'rename' | 'copy'> {
    if (JSON.stringify(place) === JSON.stringify(target)) return this.#withFiles(place, 'compareFiles', [undefined, path, to, moving]);
    return this.#withFiles(place, 'compareFiles', [path, to, moving], { other: target });
  }

  moveFile(place: Place, path: string, to: string, how: 'replace' | 'refuse' | 'exchange' = 'replace'): Promise<void> {
    return this.#withFiles(place, 'moveFile', [path, to, how]);
  }

  removeFiles(place: Place, path: string): Promise<void> {
    return this.#withFiles(place, 'removeFiles', [path]);
  }

  followFiles(place: Place, options?: { files?: boolean }): Promise<Bytes> {
    return this.#withFiles(place, 'followFiles', [options?.files ?? false]);
  }

  changes(container: string): Promise<FileChange[]> {
    return this.#withFiles({ container }, 'changes', [], { isBare: true });
  }

  readLayer(container: string): Promise<Bytes> {
    return this.#withFiles({ container }, 'readLayer', [], { isBare: true });
  }

  size(container: string): Promise<number> {
    return this.#withFiles({ container }, 'size', [], { isBare: true });
  }

  volumeSize(volume: string): Promise<number> {
    return this.#withFiles({ volume }, 'size');
  }

  download(url: string, method: 'GET' | 'HEAD', signal?: AbortSignal): Promise<WebFile> {
    return download(url, method, signal);
  }

  // --- Moments --------------------------------------------------------------------------------

  /**
   * Copies the whole machine as it is now: all programs, their files in memory, and the network.
   * They only stop for a short time. docs/saving.md says how this works.
   */
  save(): Promise<MomentInfo> {
    return this.#caller.call('saveMoment');
  }

  /**
   * Everything is as it was at that moment, and goes on from there. Containers and programs that
   * did not exist yet are gone, and connections to the outside break.
   */
  restore(moment: number): Promise<{ pause: number }> {
    return this.#caller.call('restoreMoment', moment);
  }

  /** Frees the memory that a moment uses. */
  forget(moment: number): Promise<void> {
    return this.#caller.call('forgetMoment', moment);
  }

  /** Phase 1 of durable checkpoint capture: freezes guests & captures memory, awaiting `commitCheckpoint` or `abortCheckpoint`. */
  beginCheckpoint(options?: BeginCheckpointOptions): Promise<PreparedCheckpoint | null> {
    return this.#caller.call<PreparedCheckpoint | null>('beginCheckpoint', options).catch(rethrowCheckpointError);
  }

  /** Phase 2 of durable checkpoint capture: commits the prepared generation with opaque engine bytes. */
  commitCheckpoint(id: number, engine?: Uint8Array | null): Promise<SavedCheckpoint> {
    return this.#caller.call<SavedCheckpoint>('commitCheckpoint', id, engine ?? null).catch(rethrowCheckpointError);
  }

  /** Aborts a pending checkpoint capture from `beginCheckpoint`, resuming guests and disk. */
  abortCheckpoint(id: number): Promise<void> {
    return this.#caller.call<void>('abortCheckpoint', id).catch(rethrowCheckpointError);
  }

  /** Convenience 1-phase durable checkpoint save (use `{ freeze: true }` for manual Suspend). */
  saveCheckpoint(options?: SaveCheckpointOptions): Promise<SavedCheckpoint | null> {
    return this.#caller.call<SavedCheckpoint | null>('saveCheckpoint', options).catch(rethrowCheckpointError);
  }

  /**
   * Phase 1 of durable checkpoint restore: verifies checkpoint, loads memory, and awaits disk
   * reopen while keeping guests frozen until `finishRestore()` (or `abortRestore()`).
   */
  restoreCheckpoint(options?: RestoreCheckpointOptions): Promise<RestoredCheckpoint> {
    return this.#caller.call<RestoredCheckpoint>('restoreCheckpoint', options).catch(rethrowCheckpointError);
  }

  /** Phase 2 of restore: releases guest workers after engine validation and run reattachment. */
  finishRestore(): Promise<void> {
    return this.#caller.call<void>('finishRestore').catch(rethrowCheckpointError);
  }

  /** Aborts a pending restore before `finishRestore()`, keeping guests frozen with zero progress. */
  abortRestore(): Promise<void> {
    return this.#caller.call<void>('abortRestore').catch(rethrowCheckpointError);
  }

  /** Probes the latest committed durable checkpoint against this machine's build and disk state. */
  probeCheckpoint(options?: ProbeCheckpointOptions): Promise<CheckpointProbe> {
    return this.#caller.call<CheckpointProbe>('probeCheckpoint', options).catch(rethrowCheckpointError);
  }

  // --- Files and tests ------------------------------------------------------------------------

  /**
   * Resolves when everything that programs have written so far is on the disk. This happens every
   * few seconds anyway. A page should also call it when the user leaves it.
   */
  sync(): Promise<void> {
    return this.#caller.call('sync');
  }

  /** Adds files to a container, by their absolute paths. Replaces those that exist. */
  addFiles(container: string, files: [path: string, file: NewFile][]): Promise<void> {
    return this.#caller.call('addFiles', container, files);
  }

  /** Sends a signal to any process of a container. Returns whether there is one with this number. */
  kill(container: string, pid: number, signal: number): Promise<boolean> {
    return this.#caller.call('kill', container, pid, signal);
  }

  /** The contents of a file, or null if it does not exist. */
  readFile(container: string, path: string): Promise<Uint8Array | null> {
    return this.#caller.call('readFile', container, path);
  }

  /** Everything that runs in the kernel, for tests and for looking at what hangs. */
  list(): Promise<Everything> {
    return this.#caller.call('list');
  }

  statistics(): Promise<Statistics> {
    return this.#caller.call('statistics');
  }
}

class RemoteProcess implements ProcessHandle {
  readonly pid: number;
  readonly run: number;
  readonly #caller: Caller;

  constructor(caller: Caller, { run, pid }: Started) {
    this.#caller = caller;
    this.run = run;
    this.pid = pid;
  }

  output(): ReturnType<ProcessHandle['output']> {
    return this.#caller.call('output', this.run);
  }

  input(data: Uint8Array): Promise<void> {
    return this.#caller.call('input', this.run, data);
  }

  endInput(): Promise<void> {
    return this.#caller.call('endInput', this.run);
  }

  signal(signal: number): Promise<void> {
    return this.#caller.call('signal', this.run, signal);
  }

  resize(size: TerminalSize): Promise<void> {
    return this.#caller.call('resize', this.run, size);
  }

  exit(): Promise<Exit> {
    return this.#caller.call('exit', this.run);
  }

  release(): void {
    this.#caller.call('release', this.run).catch((error) => console.warn(`Could not release run ${this.run}`, error));
  }
}

/** Ends a connection that nobody has taken. */
function refuse(connection: PortConnection | null): void {
  connection?.readable.cancel().catch(() => {});
  connection?.writable.abort().catch(() => {});
}

function rethrowCheckpointError(error: unknown): never {
  if (error instanceof Error && error.name === 'CheckpointError' && 'status' in error) {
    const { status, uncertain, generation, savedAt } = error as Error & {
      status: CheckpointFailureStatus;
      uncertain?: boolean;
      generation?: number;
      savedAt?: number;
    };
    throw new CheckpointError(status, error.message, { uncertain, generation, savedAt });
  }
  throw error;
}
