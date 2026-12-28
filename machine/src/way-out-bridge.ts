// The way out in a browser: cauldron-bridge on the user's PC, over a WebSocket.
//
// This keeps the link up. It says hello, tries again when the bridge is gone, and
// opens the published ports again. It also asks the bridge's name server.
// bridge-link.ts does the rest. bridge/README.md describes the messages.

import { platform } from '#platform';
import { parseAddress } from './addresses.ts';
import { BridgeLink, blocked } from './bridge-link.ts';
import { ByteQueue } from './byte-queue.ts';
import { CODE, REASON, TYPE, readReply, writeQuery, type Reply } from './dns-message.ts';
import { NetworkError, type Connection, type DatagramFlow, type Endpoint } from './gossamer.ts';
import { LookupError, type Listener, type WayOut } from './way-out.ts';

export const BRIDGE_URL = 'ws://127.0.0.1:22853/';

export interface BridgeOptions {
  /** Where the bridge is. The default is `BRIDGE_URL`. */
  url?: string;
  /** The bridge prints it when it starts. */
  token: string;
  /** Another program that starts the bridge, and that takes its options. See `WayOut`. */
  startedBy?: string;
  /** Called whenever the state changes. */
  onChange?: (state: BridgeState) => void;
  /** Opens the WebSocket. Tests in Node have to say which page they are. */
  open?: (url: string) => WebSocket;
  /** Next to which file bridge-client.wasm is, as in `Platform.wasmFile`. */
  base?: string;
}

/**
 * Why the bridge is off. After `wrongToken` and `wrongVersion`, only a new
 * `BridgeWayOut` can help. In all other cases, this one keeps trying.
 */
export type BridgeProblem =
  /** It does not run, or it does not allow this page. A browser does not say which. */
  | 'unreachable'
  | 'wrongToken'
  | 'wrongVersion'
  | 'tooManyClients'
  /** Something that should not happen. The message says more. */
  | 'broken'
  /** Somebody called `close`. */
  | 'closed';

export interface BridgeState {
  status: 'connecting' | 'on' | 'off';
  /** Why it is off, or null. */
  problem: BridgeProblem | null;
  /** The same for a person to read. */
  message: string;
}

const VERSION = 1;
/** What the bridge says with the code of a WebSocket that it closes. */
const PROBLEMS: Record<number, BridgeProblem> = { 4401: 'wrongToken', 4426: 'wrongVersion', 4429: 'tooManyClients' };
/** Trying again cannot help. */
const FINAL: readonly BridgeProblem[] = ['wrongToken', 'wrongVersion', 'closed'];

/** Whoever has the port may be another program, which never answers. */
const WELCOME_TIMEOUT = 5000;
/** How long to wait before the next try. It grows from one to the other. */
const FIRST_PAUSE = 250;
const LAST_PAUSE = 10_000;
/** How long a program waits for a link that is not up yet. */
const PATIENCE = 1000;
/** How many UDP packets of a flow wait with it. The rest gets lost, as in any network. */
const MOST_WAITING = 16;
/** When another program has taken a port in the meantime. */
const TRY_PORT_AGAIN = 5000;

/** Our ports for published ones. Those above are for connections that we open. */
const FIRST_PORT = 1024;
const LAST_PORT = 16383;

const DNS_PORT = 53;
/** When to ask again if there is no answer, and when to give up. The bridge itself needs 4 seconds to give up on one name server. */
const ASK_AGAIN = [2500, 6000];
const LOOKUP_TIMEOUT = 12_000;
/** The largest answer that a name server should send in one packet. Larger ones may get lost on the way to the bridge. */
const LARGEST_ANSWER = 1232;

/** What the bridge says. */
type FromBridge =
  | { type: 'welcome'; address: string; gateway: string; dns: string; mtu: number }
  | { type: 'published' | 'unpublished'; ports: { host_port: number; error?: string }[] };

/** A port on the PC. It stays here until somebody closes it, also while the bridge is gone. */
interface PublishedPort {
  protocol: 'tcp' | 'udp';
  /** 0 until the bridge has picked one. */
  hostPort: number;
  /** Ours. No two published ports have the same one. */
  clientPort: number;
  /** Lets visitors in. */
  open(link: BridgeLink): void;
  close(link: BridgeLink): void;
  opened: PromiseWithResolvers<Listener>;
  isOpened: boolean;
}

export class BridgeWayOut implements WayOut {
  readonly #options: BridgeOptions;
  #state: BridgeState = { status: 'connecting', problem: null, message: 'Connecting to cauldron-bridge.' };
  #module: Promise<WebAssembly.Module> | null = null;
  #socket: WebSocket | null = null;
  /** Only while it is on. */
  #link: BridgeLink | null = null;
  readonly #watchers = new Set<() => void>();
  #dns = '';
  /** Resolves when it is on or off. */
  #decided = Promise.withResolvers<void>();
  #pause = FIRST_PAUSE;
  /** For the next try, or for the welcome. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #ports = new Set<PublishedPort>();
  #nextPort = FIRST_PORT;
  /** What the next `published` messages are about. The bridge answers in order. */
  #asked: PublishedPort[][] = [];

  constructor(options: BridgeOptions) {
    this.#options = options;
    void this.#start();
  }

  get state(): BridgeState {
    return this.#state;
  }

  get isUp(): boolean {
    return this.#link !== null;
  }

  watchLink(changed: () => void): () => void {
    this.#watchers.add(changed);
    return () => this.#watchers.delete(changed);
  }

  get problem(): string {
    return this.#state.message;
  }

  get startedBy(): string | undefined {
    return this.#options.startedBy;
  }

  // --- The link -------------------------------------------------------------------------

  async #start(): Promise<void> {
    let module: WebAssembly.Module;
    let socket: WebSocket;
    try {
      module = await (this.#module ??= platform.compile(platform.wasmFile('bridge-client', this.#options.base)));
      if (this.#isClosed) return;
      const url = this.#options.url ?? BRIDGE_URL;
      socket = this.#options.open?.(url) ?? new WebSocket(url);
    } catch (error) {
      this.#module = null;
      if (!this.#isClosed) this.#lose('broken', (error as Error).message);
      return;
    }
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    this.#timer = setTimeout(() => this.#end(socket, 'unreachable'), WELCOME_TIMEOUT);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', version: VERSION, token: this.#options.token }));
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data !== 'string') return this.#link?.receive(data);
      try {
        this.#hear(JSON.parse(data), module, socket);
      } catch (error) {
        this.#end(socket, 'broken', (error as Error).message);
      }
    };
    socket.onclose = ({ code, reason }) => {
      // 1001 and 1006 are the usual ways for a bridge to go, and to not be there.
      this.#end(socket, PROBLEMS[code] ?? (code === 1001 || code === 1006 ? 'unreachable' : 'broken'), reason || `code ${code}`);
    };
  }

  #hear(message: FromBridge, module: WebAssembly.Module, socket: WebSocket): void {
    if (message.type === 'published') return this.#settle(message.ports);
    if (message.type !== 'welcome') return;
    clearTimeout(this.#timer);
    const { address, gateway, dns, mtu } = message;
    const onBroken = (error: Error) => this.#end(socket, 'broken', error.message);
    this.#link = new BridgeLink(module, socket, { address, gateway, mtu, onBroken });
    this.#dns = dns;
    this.#pause = FIRST_PAUSE;
    this.#publish([...this.#ports]);
    this.#setState({ status: 'on', problem: null, message: 'Containers can reach the internet through cauldron-bridge.' });
  }

  /** This WebSocket is of no use any more. */
  #end(socket: WebSocket, problem: BridgeProblem, detail = ''): void {
    if (this.#socket !== socket) return;
    this.#socket = null;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    this.#lose(problem, detail);
  }

  #lose(problem: BridgeProblem, detail = ''): void {
    clearTimeout(this.#timer);
    const wasOn = this.#link !== null;
    this.#link?.close();
    this.#link = null;
    // Nobody can answer a bind sent on the lost link.
    for (const batch of this.#asked) {
      for (const port of batch) {
        if (!port.isOpened && this.#ports.delete(port)) port.opened.reject(new NetworkError('ENETUNREACH'));
      }
    }
    this.#asked = [];
    if (wasOn && problem === 'unreachable') {
      // It may only be starting again, so this does not say yet that it is off.
      this.#setState({ status: 'connecting', problem: null, message: 'cauldron-bridge has stopped. Connecting again.' });
    } else {
      this.#setState({ status: 'off', problem, message: explain(problem, detail, this.startedBy) });
    }
    if (FINAL.includes(problem)) return;
    this.#timer = setTimeout(() => void this.#start(), this.#pause);
    this.#pause = Math.min(this.#pause * 2, LAST_PAUSE);
  }

  #setState(state: BridgeState): void {
    const { status, problem, message } = this.#state;
    this.#state = state;
    if (state.status === 'connecting') this.#decided = Promise.withResolvers();
    else this.#decided.resolve();
    if ((state.status === 'on') !== (status === 'on')) {
      for (const changed of this.#watchers) changed();
    }
    if (state.status === status && state.problem === problem && state.message === message) return;
    // In a microtask, an error in somebody else's code cannot stop what happens here.
    queueMicrotask(() => this.#options.onChange?.(state));
  }

  get #isClosed(): boolean {
    return this.#state.problem === 'closed';
  }

  async settled(): Promise<void> {
    if (this.#state.status === 'connecting') await within(PATIENCE, this.#decided.promise);
  }

  async #reach(): Promise<BridgeLink> {
    await this.settled();
    if (!this.#link) throw new NetworkError('ENETUNREACH', this.#state.message);
    return this.#link;
  }

  /** Ends everything, for good. */
  close(): void {
    if (this.#isClosed) return;
    if (this.#socket) this.#end(this.#socket, 'closed');
    else this.#lose('closed');
    for (const { opened } of this.#ports) opened.reject(new NetworkError('ENETUNREACH', this.#state.message));
    this.#ports.clear();
  }

  // --- Connections ------------------------------------------------------------------------

  async connect(to: Endpoint, signal?: AbortSignal): Promise<Connection> {
    return (await this.#reach()).connect(to, signal);
  }

  datagrams(to: Endpoint, onError: (error: NetworkError) => void): DatagramFlow {
    // Packets can already be sent while the link is being set up.
    let waiting: Uint8Array[] = [];
    let isClosed = false;
    let inner: DatagramFlow | null = null;
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => {
        if (inner) inner.send(data);
        else if (waiting.length < MOST_WAITING) waiting.push(data.slice());
      },
      close: () => {
        isClosed = true;
        waiting = [];
        inner?.close();
      },
    };
    const open = (link: BridgeLink) => {
      inner = link.datagrams(to, onError);
      inner.onData = (data) => flow.onData?.(data);
      for (const data of waiting.splice(0)) inner.send(data);
    };
    const fail = (error: NetworkError) => {
      flow.send = () => {};
      if (!isClosed) onError(error);
    };
    void this.#reach().then((link) => void (isClosed || open(link))).catch(fail);
    return flow;
  }

  async ping(address: string): Promise<boolean> {
    return (await this.#reach()).ping(address);
  }

  // --- Names ------------------------------------------------------------------------------

  async lookup(name: string): Promise<string[]> {
    const plain = name.replace(/\.$/, '');
    if (!isName(plain)) throw new LookupError('ENOTFOUND');
    const id = Math.floor(Math.random() * 65536);
    const answer = await this.query(writeQuery(plain, TYPE.A, { id, edns: LARGEST_ANSWER }));
    let reply: Reply;
    try {
      reply = readReply(answer);
    } catch {
      throw new LookupError('EAGAIN', 'The name server sent a damaged answer');
    }
    const { code, records, reason } = reply;
    if (reason?.code === REASON.blocked) {
      // A name server on the internet can give the same reason, in other words.
      const [, address = ''] = /^(\S+) is /.exec(reason.text) ?? [];
      if (parseAddress(address)) throw blocked(address);
    }
    if (code === CODE.noSuchName) throw new LookupError('ENOTFOUND');
    if (code !== CODE.ok) throw new LookupError(isFromBridge(reason) ? 'ENETUNREACH' : 'EAGAIN', reason?.text);
    return records.filter(({ type }) => type === TYPE.A).map(({ data }) => data);
  }

  async query(message: Uint8Array): Promise<Uint8Array> {
    try {
      const link = await this.#reach();
      const server = { address: this.#dns, port: DNS_PORT };
      const answer = await askOverUdp(link, server, message);
      return answer[2]! & 2 ? await askOverTcp(link, server, message) : answer;
    } catch (error) {
      throw error instanceof LookupError ? error : new LookupError('EAGAIN', (error as Error).message);
    }
  }

  // --- Ports on the PC ----------------------------------------------------------------------

  listen(at: Endpoint, accept: (connection: Connection) => void): Promise<Listener> {
    return this.#listen('tcp', at, (port) => ({
      open: (link) => link.openPort(port.clientPort, port.hostPort, accept),
      close: (link) => link.closePort(port.clientPort),
    }));
  }

  listenDatagrams(at: Endpoint, accept: (flow: DatagramFlow, from: Endpoint) => void): Promise<Listener> {
    return this.#listen('udp', at, (port) => ({
      open: (link) => link.openDatagramPort(port.clientPort, accept),
      close: (link) => link.closeDatagramPort(port.clientPort),
    }));
  }

  async #listen(
    protocol: 'tcp' | 'udp',
    { address, port: hostPort }: Endpoint,
    actions: (port: PublishedPort) => Pick<PublishedPort, 'open' | 'close'>,
  ): Promise<Listener> {
    if (address !== '127.0.0.1') {
      throw new NetworkError('EACCES', `cauldron-bridge only opens ports on 127.0.0.1, not on ${address}`);
    }
    if (this.#isClosed) throw new NetworkError('ENETUNREACH', this.#state.message);
    const port = { protocol, hostPort, clientPort: this.#freePort(), opened: Promise.withResolvers<Listener>(), isOpened: false } as PublishedPort;
    Object.assign(port, actions(port));
    this.#ports.add(port);
    if (this.#link) this.#publish([port]);
    return port.opened.promise;
  }

  #freePort(): number {
    const isTaken = (port: number) => [...this.#ports].some(({ clientPort }) => clientPort === port);
    do this.#nextPort = this.#nextPort === LAST_PORT ? FIRST_PORT : this.#nextPort + 1;
    while (isTaken(this.#nextPort));
    return this.#nextPort;
  }

  #publish(ports: PublishedPort[]): void {
    if (ports.length === 0) return;
    this.#asked.push(ports);
    this.#say('publish', ports);
  }

  #say(type: 'publish' | 'unpublish', ports: PublishedPort[]): void {
    const list = ports.map(({ protocol, hostPort, clientPort }) => ({ protocol, host_port: hostPort, client_port: clientPort }));
    this.#socket?.send(JSON.stringify({ type, ports: list }));
  }

  /** Handles the answer to `publish`. */
  #settle(results: { host_port: number; error?: string }[]): void {
    const link = this.#link!;
    this.#asked.shift()?.forEach((port, i) => {
      const { host_port: hostPort, error } = results[i]!;
      // Somebody has closed it in the meantime.
      if (!this.#ports.has(port)) return;
      if (error === undefined) {
        // If the bridge picked the port, it has to be the same one again.
        port.hostPort = hostPort;
        port.open(link);
        port.isOpened = true;
        return port.opened.resolve({ port: hostPort, close: () => this.#close(port) });
      }
      if (!port.isOpened) {
        this.#ports.delete(port);
        return port.opened.reject(new NetworkError(toCode(error), `Port ${port.hostPort}: ${error}`));
      }
      // It was open before the bridge was gone, and whoever opened it still counts on it.
      setTimeout(() => {
        if (this.#link === link && this.#ports.has(port)) this.#publish([port]);
      }, TRY_PORT_AGAIN);
    });
  }

  #close(port: PublishedPort): void {
    if (!this.#ports.delete(port) || !this.#link) return;
    port.close(this.#link);
    this.#say('unpublish', [port]);
  }
}

/** What a person can do about it. */
function explain(problem: BridgeProblem, detail: string, startedBy?: string): string {
  switch (problem) {
    case 'unreachable': {
      if (startedBy) return `cauldron-bridge does not answer. Check that ${startedBy} still runs.`;
      const origin = globalThis.location?.origin;
      const option = origin && origin !== 'null' ? `--origin ${origin}` : '--origin and the address of this page';
      return `cauldron-bridge does not answer. Either it is not running, or it does not allow this page. Start it with ${option}.`;
    }
    case 'wrongToken':
      return 'cauldron-bridge does not accept this token. Use the one that it printed when it started.';
    case 'wrongVersion':
      return 'This page and cauldron-bridge do not fit together. Reload the page, and get the latest cauldron-bridge.';
    case 'tooManyClients':
      return 'Too many pages use cauldron-bridge already. Close one of them.';
    case 'broken':
      return `The connection to cauldron-bridge failed: ${detail}`;
    case 'closed':
      return 'The connection to cauldron-bridge is closed.';
  }
}

/** The bridge explains in words why it could not open a port. */
function toCode(error: string) {
  if (error.includes('already in use')) return 'EADDRINUSE';
  return error.includes('does not allow') ? 'EACCES' : 'EINVAL';
}

/** The bridge has reached no name server. A name server can give the same reason, when it reaches no other one itself. */
const isFromBridge = (reason: Reply['reason']) => reason?.code === REASON.networkError && /^(name server|this PC) /.test(reason.text);

/** Whether this can be a name at all. Everything else would only confuse the name server. */
function isName(name: string): boolean {
  return name.length <= 253 && name.split('.').every((label) => /^[\x21-\x7e]{1,63}$/.test(label));
}

/** Waits for a promise, but only for some time. */
async function within(milliseconds: number, promise: Promise<unknown>): Promise<void> {
  const late = Promise.withResolvers<void>();
  const timer = setTimeout(late.resolve, milliseconds);
  await Promise.race([promise, late.promise]);
  clearTimeout(timer);
}

/** Asks a name server in a packet, and again if nothing comes back. Whichever answer is first counts. */
async function askOverUdp(link: BridgeLink, server: Endpoint, message: Uint8Array): Promise<Uint8Array> {
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  const flow = link.datagrams(server, reject);
  flow.onData = (data) => {
    if (data.length >= 12 && data[0] === message[0] && data[1] === message[1]) resolve(data);
  };
  const timers = ASK_AGAIN.map((time) => setTimeout(() => flow.send(message), time));
  timers.push(setTimeout(() => reject(new LookupError('ENETUNREACH', 'No name server answered')), LOOKUP_TIMEOUT));
  flow.send(message);
  try {
    return await promise;
  } finally {
    timers.forEach(clearTimeout);
    flow.close();
  }
}

/** Asks over TCP, where an answer can have any length. */
async function askOverTcp(link: BridgeLink, server: Endpoint, message: Uint8Array): Promise<Uint8Array> {
  const connection = await link.connect(server, AbortSignal.timeout(LOOKUP_TIMEOUT));
  const timer = setTimeout(connection.reset, LOOKUP_TIMEOUT);
  try {
    // The length comes first, in two bytes.
    const writer = connection.writable.getWriter();
    await writer.write(Uint8Array.of(message.length >> 8, message.length, ...message));
    const received = new ByteQueue();
    for await (const chunk of connection.readable) {
      received.push(chunk);
      const length = received.length < 2 ? Infinity : (received.at(0) << 8) | received.at(1);
      if (received.length >= 2 + length) return received.take(2 + length).subarray(2);
    }
    throw new Error('The name server ended the connection too early');
  } finally {
    clearTimeout(timer);
    connection.reset();
  }
}
