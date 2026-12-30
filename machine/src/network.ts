// The network as a part of the machine: gives containers their addresses, opens their
// published ports, and passes on what other threads want to do with Gossamer.
//
// The pieces: KernelGossamer connects programs with JavaScript. Gateway decides where
// connections to the outside go, and answers name lookups. A WayOut makes them real.
// Previews shows published ports in the browser.

import { platform } from '#platform';
import type { AddressRules } from './addresses.ts';
import { failure, type Part } from './containers.ts';
import { type GitRequestsOptions, GitRequests, type Login, NoLogin, type SignIn } from './git-requests.ts';
import type { LocalConnection, SocketFile, SocketFileOptions } from './gossamer.ts';
import { HttpClient } from './http.ts';
import { KernelGossamer, type SavedGossamer } from './kernel-gossamer.ts';
import { type Kernel, NETWORK } from './kernel.ts';
import type { RequestedPort } from './open-ports.ts';
import { Gateway, type PortAnswer, type SavedGateway, type WebProxy } from './outside.ts';
import { ownerOfViews } from './preview-address.ts';
import { type PageOwner, type PreviewPlace, Previews } from './previews.ts';
import { tell } from './rpc.ts';
import { addToolSettings } from './tool-settings.ts';
import { type ContainerSpec, isSocket, type Mount, type NetworkConnection, type Program, RuntimeError } from './types.ts';
import type { BridgeOptions, BridgeState } from './way-out-bridge.ts';
import type { WayOut } from './way-out.ts';

/** Where cauldron-bridge is, and the token that it has printed. */
export type BridgeAddress = Pick<BridgeOptions, 'url' | 'token' | 'startedBy'>;
export type { BridgeState };

export interface NetworkOptions {
  /** Containers only reach each other, and no published port opens on this PC. */
  isOffline?: boolean;
  /** In Node: which private addresses containers may reach. All public ones are allowed. */
  rules?: AddressRules;
  /** On a page: where its own server passes on what Git says, see server/git.ts. By default `/git/`. */
  git?: string;
  /** In Node: other addresses for Git servers, for example `{ 'github.com': 'http://127.0.0.1:3000' }`. For tests. */
  gitServers?: Record<string, string>;
  /**
   * For tests: the URL of a module that takes the place of everything outside. Its
   * `createWorld(gossamer, container)` is called before a container starts.
   */
  world?: string;
}

/** A socket in a container whose server is another thread. */
interface OpenSocket {
  /** The number that `Machine` has for it, or null for the engine's own ones. */
  number: number | null;
  container: string;
  /** For a Unix socket. */
  path?: string;
  options?: SocketFileOptions;
  /** For TCP. */
  port?: number;
  /** For the engine: which of its sockets it is. */
  to?: 'sshAgent';
}

/** In milliseconds. Whoever takes a permission back sees it work, and a busy program does not ask for each request. */
const YES_COUNTS = 1000;
/** The engine may have to ask the person. It gives up by itself when they have looked at the question for ten minutes. */
const PATIENCE = 15 * 60_000;

interface SavedNetwork {
  running: string[];
  /** Missing in older ones. */
  askers?: string[];
  projects?: [container: string, project: string][];
  gossamer: SavedGossamer;
  gateway: SavedGateway;
  git: ReturnType<GitRequests['save']>;
  sockets: OpenSocket[];
}

const loadBridge = () => import('./way-out-bridge.ts');

export class Network implements Part {
  readonly reasons = NETWORK;
  /** For the parts that look at it. */
  readonly gossamer: KernelGossamer;
  readonly #gateway: Gateway;
  readonly #scry: WebProxy | null;
  readonly #git: GitRequests | null;
  readonly #previews: Previews;
  readonly #sockets = new Map<OpenSocket, SocketFile>();
  /** The containers that run. */
  readonly #running = new Set<string>();
  /** Those with `asksForPorts`. */
  readonly #askers = new Set<string>();
  /** The project of each container that runs and has one. */
  readonly #projects = new Map<string, string>();
  /** By `CONTAINER OTHER`: until when the engine's last yes counts. */
  readonly #allowed = new Map<string, number>();
  readonly #options: NetworkOptions;
  /** Where the files of the machine are. */
  readonly #base: string;
  /** Resolves once the way out is there, if there will be one. */
  #ready: Promise<void>;
  #wayOut: WayOut | null = null;
  #isClosed = false;

  constructor(kernel: Kernel, base: string, options: NetworkOptions = {}) {
    const { isOffline = false } = options;
    this.#base = base;
    this.#options = options;
    this.gossamer = new KernelGossamer(kernel);
    this.#scry = isOffline ? null : openScry();
    this.#git = isOffline ? null : openGit(options, (container, from) => this.gossamer.programOf(container, from));
    this.#gateway = new Gateway(this.gossamer, {
      scry: this.#scry,
      git: this.#git,
      askForPort: (container, other, port, signal) => this.#askForPort(container, other, port, signal),
      onRefused: (refusal) => tell(platform.parent, 'refused', refusal),
      onPorts: (isMoved, problems) => {
        if (isMoved) this.#previews.portsChanged();
        tell(platform.parent, 'open', { ports: this.#gateway.openPorts.list(), problems });
      },
    });
    this.#previews = new Previews({
      ports: () => this.#gateway.openPorts.numbers(),
      connect: (port) => this.#gateway.openPorts.connect(port),
      refusal: (from, port) => this.#refusal(from, port),
    });
    this.gossamer.outside = this.#gateway;
    this.gossamer.watchPorts((container) => tell(platform.parent, 'ports', container));
    this.#ready = isOffline ? Promise.resolve() : this.#useBridge(null);
    // Only some programs need this code, but the server that it comes from can be gone when they do.
    if (!isOffline) for (const load of [loadBridge, platform.scry?.takeAlong]) load?.().catch(() => {});
  }

  /** Without a bridge, only what the platform has by itself is left. In a browser, that is nothing. */
  async #useBridge(address: BridgeAddress | null): Promise<void> {
    const wayOut = address ? await this.#openBridge(address) : ((await platform.openWayOut?.(this.#options.rules)) ?? null);
    if (this.#isClosed) return wayOut?.close();
    const before = this.#wayOut;
    this.#wayOut = wayOut;
    this.#gateway.bridge = wayOut;
    before?.close();
    if (!address && before) tell(platform.parent, 'bridge', null);
    // On startup the engine immediately tries to recover omitted backup layers.
    // Give a saved bridge its usual bounded chance to connect first.
    if (address) await wayOut?.settled?.();
  }

  async #openBridge(address: BridgeAddress): Promise<WayOut> {
    const { BridgeWayOut } = await loadBridge();
    const bridge: WayOut = new BridgeWayOut({
      ...address,
      base: this.#base,
      onChange: (state) => {
        // Another one may have taken its place.
        if (bridge !== this.#wayOut) return;
        if (state.status === 'on') this.#gateway.bridgeAnswers();
        tell(platform.parent, 'bridge', state);
      },
    });
    return bridge;
  }

  answer(): void {
    this.gossamer.answer();
  }

  /** A page of a container reaches the ports that the container itself does. */
  async #refusal(from: PageOwner | null, port: number): Promise<{ message: string; advice: string } | null> {
    const { openPorts } = this.#gateway;
    const other = openPorts.ownerOf(port);
    if (!other) return null;
    const container = from && ('view' in from ? await this.#ownerOf(from.view) : openPorts.ownerOf(from.port));
    if (container) return this.#gateway.refusal(container, other, port);
    // Everybody reaches what belongs to no project.
    if (!this.#askers.has(other)) return null;
    return { message: `A page that does not say whose it is asked for port ${port} of this PC, which belongs to an environment.`, advice: 'Only pages from the same environment can use this port.' };
  }

  /** All containers of a project reach the same ports, so any of them can answer for a view. */
  async #ownerOf(view: string): Promise<string | null> {
    for (const id of this.#running) if ((await ownerOfViews(this.#projects.get(id) ?? id)) === view) return id;
    return null;
  }

  /** Ports have no limit for the containers of people, as in Docker. `signal` ends the question for the person, too. */
  async #askForPort(container: string, other: string, port: number, signal?: AbortSignal): Promise<PortAnswer> {
    if (!this.#askers.has(container)) return { may: true };
    const key = `${container} ${other}`;
    if ((this.#allowed.get(key) ?? 0) > Date.now()) return { may: true };
    const late = AbortSignal.timeout(PATIENCE);
    const { status, result } = await askEngine(container, 0, 'access/port', { container: other, port }, signal ? AbortSignal.any([signal, late]) : late);
    if (status !== 200) throw new Error(result.message);
    if (this.#allowed.size > 1000) this.#allowed.clear();
    if (result.may) this.#allowed.set(key, Date.now() + YES_COUNTS);
    return result;
  }

  // --- Containers -----------------------------------------------------------------------

  create(number: number, { id }: ContainerSpec): void {
    // It gets its networks when it starts. Before that, sockets can already be opened in it.
    this.gossamer.addContainer(id, [], number);
  }

  async start(number: number, { id, networks, networkOf, ports, openPorts = false, seesPorts = openPorts, asksForPorts = false, project, mounts }: ContainerSpec): Promise<void> {
    await this.#ready;
    // `prepare` has to know it.
    await this.#gateway.settled();
    if (networkOf !== undefined) {
      if (!this.#running.has(networkOf)) throw failure('failed', `cannot join network of a non running container: ${networkOf}`);
      this.gossamer.share(id, networkOf);
    }
    this.#running.add(id);
    if (asksForPorts) this.#askers.add(id);
    else this.#askers.delete(id);
    if (project) this.#projects.set(id, project);
    this.gossamer.addContainer(id, networks, number);
    // Whoever has the network of another container must not change what `localhost` is there.
    if (networkOf === undefined || seesPorts) this.gossamer.shareLoopback(id, seesPorts);
    if (openPorts) this.#gateway.openPorts.follow(id);
    for (const mount of mounts) await this.mount(id, mount);
    const { world } = this.#options;
    if (world) await (await import(world)).createWorld(this.gossamer, id);
    await this.#gateway.openPorts.publish(id, ports);
  }

  async mount(id: string, mount: Mount): Promise<void> {
    if (!isSocket(mount)) return;
    const isAgent = mount.type === 'sshAgent';
    // The agent is only where people work, and asks a person.
    const isOpen = mount.type === 'api' ? mount.open : isAgent;
    const options = { mode: isOpen ? 0o666 : 0o660 };
    await this.#openSocket({ number: null, container: id, path: mount.target, options, ...(isAgent && { to: 'sshAgent' }) });
  }

  unmount(id: string, mount: Mount): void {
    if (!isSocket(mount)) return;
    this.#closeSockets(({ number, container, path }) => number === null && container === id && path === mount.target);
  }

  /** Tools have to know where Scry is the only way out, and where Cauldron signs in for them. */
  prepare(program: Program, id: string): Program {
    if (!this.gossamer.hasWayOut(id)) return program;
    if (program.gitHosts) this.#git?.use(id, program.gitHosts);
    const bridge = !this.#scry || (this.#gateway.bridge?.isUp ?? false);
    return { ...program, env: addToolSettings(program.env, { place: platform.scry?.place ?? 'page', bridge, gitHosts: this.#git ? program.gitHosts : [] }) };
  }

  end(number: number, id: string): void {
    this.#running.delete(id);
    this.#projects.delete(id);
    // Their files are about to go, like everything that is mounted.
    this.#closeSockets(({ number, container }) => number === null && container === id);
    this.#gateway.openPorts.end(id);
    // As in Docker, nobody finds a container that does not run.
    this.gossamer.addContainer(id, [], number);
  }

  remove(_number: number, id: string): void {
    this.#closeSockets(({ container }) => container === id);
    this.#gateway.openPorts.forget(id);
    this.#git?.forget(id);
    this.#askers.delete(id);
    this.gossamer.removeContainer(id);
  }

  // --- Unix sockets of other threads ------------------------------------------------------

  /** Returns the port, if it has one. */
  async #openSocket(socket: OpenSocket): Promise<number | null> {
    const { number, container, path, options, port, to } = socket;
    const accept = ({ readable, writable, program }: LocalConnection) => {
      if (number === null) tell(platform.parent, 'client', { container, ...(to && { to }), program, readable, writable });
      else tell(platform.parent, 'connection', { socket: number, readable, writable, program });
    };
    if (path !== undefined) {
      this.#sockets.set(socket, await this.gossamer.openSocket(container, path, accept, options));
      return null;
    }
    const opened = await this.gossamer.waitOnPort(container, port!, accept);
    this.#sockets.set(socket, opened);
    return opened.port;
  }

  /** Whoever waits for connections there will get no more. */
  #tellEnd({ number }: OpenSocket): void {
    if (number !== null) tell(platform.parent, 'closed', number);
  }

  #closeSockets(isMeant: (socket: OpenSocket) => boolean): void {
    for (const [socket, file] of [...this.#sockets]) {
      if (!isMeant(socket)) continue;
      this.#sockets.delete(socket);
      file.close();
      this.#tellEnd(socket);
    }
  }

  // --- Moments of the machine --------------------------------------------------------------

  save(): SavedNetwork {
    return {
      running: [...this.#running],
      askers: [...this.#askers],
      projects: [...this.#projects],
      gossamer: this.gossamer.save(),
      gateway: this.#gateway.save(),
      git: this.#git?.save() ?? [],
      // The servers of the others are not part of the machine, and may be gone by then.
      sockets: [...this.#sockets.keys()].filter(({ number }) => number === null),
    };
  }

  restore({ running, askers = running, projects = [], gossamer, gateway, git, sockets }: SavedNetwork): void {
    this.#running.clear();
    for (const id of running) this.#running.add(id);
    this.#askers.clear();
    for (const id of askers) this.#askers.add(id);
    this.#projects.clear();
    for (const [id, project] of projects) this.#projects.set(id, project);
    this.gossamer.restore(gossamer);
    this.#gateway.restore(gateway);
    this.#git?.restore(git);
    // The kernel does not know the servers any more, but their files are still there.
    for (const socket of this.#sockets.keys()) this.#tellEnd(socket);
    this.#sockets.clear();
    for (const socket of sockets) this.#openSocket(socket).catch((error) => platform.log(`${socket.path}: ${error.message}`));
  }

  close(): void {
    this.#isClosed = true;
    this.#previews.close();
    this.#gateway.close();
    this.#wayOut?.close();
  }

  // --- For other threads -----------------------------------------------------------------

  readonly methods = {
    joinNetwork: (container: string, connection: NetworkConnection) => this.gossamer.join(container, connection),
    leaveNetwork: (container: string, network: string) => this.gossamer.leave(container, network),
    listening: (container: string) => this.gossamer.listening(container),
    servePreview: (channel: MessagePort, place: PreviewPlace) => this.#previews.serve(channel, place),
    openPort: (container: string, port: number) => {
      if (!this.gossamer.has(container)) throw new RuntimeError('notFound', `No such container: ${container}`);
      return this.#gateway.openPorts.request(container, port);
    },
    openPortsAgain: (ports: RequestedPort[]) => this.#gateway.openPorts.requestAgain(ports),
    closePort: (container: string, port: number) => this.#gateway.openPorts.takeBack(container, port),
    useBridge: (address: BridgeAddress | null) => {
      const done = this.#ready.then(() => this.#useBridge(address));
      // If something goes wrong, containers start without it.
      this.#ready = done.catch(() => {});
      return done;
    },
    connect: async (container: string, port: number, options?: { loopback?: boolean }) => {
      const { readable, writable } = await this.gossamer.connect(container, port, options);
      return { readable, writable };
    },
    connectToRegistry: async (host: string, port: number, cancel?: MessagePort) => {
      const stop = new AbortController();
      if (cancel) cancel.onmessage = () => stop.abort();
      try {
        const bridge = this.#wayOut;
        if (!bridge?.isUp) throw new Error('The bridge is disconnected.');
        const { secureRegistry } = await import('./tls.ts');
        const { readable, writable } = await secureRegistry(bridge, host, port, stop.signal, this.#base);
        return { readable, writable };
      } finally {
        cancel?.close();
      }
    },
    connectToPort: async (hostPort: number) => {
      const connection = await this.#gateway.openPorts.connect(hostPort);
      return connection && { readable: connection.readable, writable: connection.writable };
    },
    openSocket: (number: number, container: string, path: string, options?: SocketFileOptions) =>
      this.#openSocket({ number, container, path, options }),
    waitOnPort: (number: number, container: string, port: number) => this.#openSocket({ number, container, port }),
    closeSocket: (number: number) => this.#closeSockets((socket) => socket.number === number),
  };
}

/** Its code is only loaded when a container uses it. */
function openScry(): WebProxy | null {
  const { scry } = platform;
  if (!scry) return null;
  let proxy: Promise<WebProxy> | undefined;
  return {
    async handleConnection(connection) {
      await (await (proxy ??= scry.open())).handleConnection(connection);
    },
  };
}

/** Null if there is no way to Git servers. Then Git goes its usual way. */
function openGit({ git, rules, gitServers }: NetworkOptions, programOf: GitRequestsOptions['programOf']): GitRequests | null {
  if (!platform.openGitServers) return null;
  let servers: ReturnType<typeof platform.openGitServers> | undefined;
  return new GitRequests({
    async send(request) {
      const way = await (servers ??= platform.openGitServers!({ way: git, rules, servers: gitServers }));
      return way.send(request);
    },
    programOf,
    signIn,
  });
}

async function signIn({ container, pid, ...wants }: SignIn, signal: AbortSignal): Promise<Login> {
  const { status, result } = await askEngine(container, pid, 'logins/sign-in', wants, signal);
  if (status === 200) return result;
  throw new NoLogin(result.message, status === 403);
}

/** Asks the engine as the machine, for a program in this container. No program can do that itself. */
async function askEngine(container: string, pid: number, path: string, wanted: object, signal: AbortSignal) {
  const question = new TransformStream<Uint8Array, Uint8Array>();
  const answer = new TransformStream<Uint8Array, Uint8Array>();
  tell(platform.parent, 'client', { container, to: 'signIn', program: { pid, uid: 0, gid: 0 }, readable: question.readable, writable: answer.writable });
  // Without a `reset` of its own: only the client can end these streams, because it holds them.
  const engine = new HttpClient(async () => ({ readable: answer.readable, writable: question.writable }));
  try {
    const body = new Blob([JSON.stringify(wanted)]);
    const headers: [string, string][] = [['Host', 'cauldron'], ['Content-Type', 'application/json']];
    const { status, body: data } = await engine.request({ method: 'POST', target: `/cauldron/v1/${path}`, headers, body, signal });
    return { status, result: JSON.parse(await new Response(data).text()) };
  } finally {
    engine.close();
  }
}
