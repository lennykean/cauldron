// One link to cauldron-bridge, from its welcome until the WebSocket closes.
//
// The link carries IPv4 packets. bridge/client/ turns connections into packets
// and back, as wasm. This file moves the packets between that and the WebSocket,
// and gives connections the form that the rest of the machine uses. It knows
// nothing about how a link starts, which is in way-out-bridge.ts.
//
// A program that does not read holds up only its own connection: its data stays
// in the wasm's buffer for that connection, which TCP then no longer fills.

import { bridgeInstance } from './bridge-module.ts';
import { AddressPolicy, isV6, parseAddress } from './addresses.ts';
import { NetworkError, type Connection, type DatagramFlow, type Endpoint } from './gossamer.ts';
import { BlockedError, HOST_ADDRESS } from './way-out.ts';

/** What the wasm offers. bridge/client/src/exports.rs explains it. */
interface Client {
  memory: WebAssembly.Memory;
  start(address: number, mtu: number, seed: number, now: number): number;
  receive(length: number, now: number): void;
  flush(now: number, room: number): number;
  connect(address: number, port: number, now: number): number;
  open_port(port: number): void;
  close_port(port: number): void;
  state(id: number): number;
  port(id: number): number;
  tcp_read(id: number, most: number): void;
  tcp_write(id: number): number;
  ignore(id: number): void;
  finish(id: number): void;
  release(id: number): void;
  send_datagram(port: number, address: number, toPort: number, length: number): number;
  ping(address: number, ident: number, seq: number): void;
}

/** The state of a connection, as in bridge/client/src/tcp.rs. */
const OPEN = 1;
const DATA = 2;
const END = 4;
const ROOM = 8;
const OVER = 16;
const FAILURE_SHIFT = 8;
const REFUSED = 1;
const RESET = 2;
const TIMED_OUT = 3;
const UNREACHABLE = 16;

const UDP = 17;
/** Codes of the ICMP message "destination unreachable". */
const NO_NETWORK = 0;
const NO_PORT = 3;
const PROHIBITED = 13;

/** The most that one read of a stream returns. */
const LARGEST_CHUNK = 256 * 1024;
/** Send no more while the browser still has this much. It never makes anybody wait by itself. */
const MOST_BUFFERED = 2 * 1024 * 1024;
/** How soon to look again whether the browser got rid of some of it. Usually an answer comes first. */
const CHECK_ROOM = 5;
const PING_TIMEOUT = 5000;
/** Our ports for UDP. The lower ones are for published ports, as for TCP. */
const FIRST_OWN_PORT = 16384;
/** The bridge has the same limit. */
const MOST_FLOWS = 1024;

const NOTHING = new Uint8Array(0);
const PC = '127.0.0.1';
const RULES = new AddressPolicy();

export interface LinkOptions {
  /** Our own address, from the bridge's welcome. */
  address: string;
  /** The bridge's address. Whoever visits a published port seems to come from there. */
  gateway: string;
  /** The size of the largest packet. */
  mtu: number;
  /** The wasm has broken, which is a bug. The link is of no use any more. */
  onBroken: (error: Error) => void;
}

export class BridgeLink {
  readonly #socket: WebSocket;
  readonly #options: LinkOptions;
  readonly #client: Client;
  /** Where the wasm takes packets and datagrams. */
  readonly #input: number;
  #memory: Uint8Array<ArrayBuffer> = NOTHING;

  readonly #connections = new Map<number, TcpEnd>();
  readonly #flows = new Map<number, Flow>();
  /** Tells whoever waits for a ping what came back: an answer, or a code of ICMP. */
  readonly #pings = new Map<number, (result: 'answer' | number) => void>();
  readonly #tcpPorts = new Map<number, (id: number, fromPort: number) => void>();
  readonly #udpPorts = new Map<number, (fromPort: number, data: Uint8Array) => void>();
  #lastPort = FIRST_OWN_PORT;
  #lastPing = 0;

  // The wasm cannot be called while it calls us. So those calls only leave notes for `#settle`.
  #changed: number[] = [];
  #notes: (() => void)[] = [];
  /** What goes through `take` and `give`. */
  #cargo: Uint8Array = NOTHING;

  readonly #defer: Deferred;
  #isFlushing = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When the timer fires. */
  #timerAt = Infinity;
  #isClosed = false;

  constructor(module: WebAssembly.Module, socket: WebSocket, options: LinkOptions) {
    this.#socket = socket;
    this.#options = options;
    this.#client = bridgeInstance(module, { page: this.#imports() }) as unknown as Client;
    const seed = Math.random() * 2 ** 32;
    this.#input = this.#client.start(toNumber(options.address), options.mtu, seed, performance.now());
    this.#defer = new Deferred(() => this.#flush());
  }

  // --- For connections ---------------------------------------------------------------

  /** Opens a TCP connection. `HOST_ADDRESS` leads to this PC. */
  async connect({ address, port }: Endpoint, signal?: AbortSignal): Promise<Connection> {
    const target = destination(address);
    if (signal?.aborted) throw nobodyWaits();
    const id = this.#client.connect(target, port, performance.now());
    if (id === 0) throw new NetworkError('ENETUNREACH', 'Too many connections are open');
    const opened = Promise.withResolvers<Connection>();
    const attempt: TcpEnd = {
      update: () => {
        const state = this.#client.state(id);
        const failure = state >> FAILURE_SHIFT;
        if (state & OPEN) {
          const local = { address: this.#options.address, port: this.#client.port(id) };
          opened.resolve(this.#add(id, local, { address, port }));
        } else if (failure) {
          this.release(id);
          opened.reject(toError(failure, address));
        }
      },
      fail: () => opened.reject(new NetworkError('ENETUNREACH', 'cauldron-bridge is gone')),
    };
    const giveUp = () => {
      // It may have opened just now.
      if (this.#connections.get(id) !== attempt) return;
      this.release(id);
      opened.reject(nobodyWaits());
    };
    this.#connections.set(id, attempt);
    this.#flushSoon();
    signal?.addEventListener('abort', giveUp, { once: true });
    try {
      return await opened.promise;
    } finally {
      signal?.removeEventListener('abort', giveUp);
    }
  }

  /** Accepts connections to one of our ports. Published ports lead there. */
  openPort(port: number, hostPort: number, accept: (connection: Connection) => void): void {
    // The bridge only opens ports on 127.0.0.1, and does not say which port a visitor has.
    this.#tcpPorts.set(port, (id, fromPort) => {
      const connection = this.#add(id, { address: PC, port: hostPort }, { address: PC, port: fromPort });
      queueMicrotask(() => accept(connection));
    });
    this.#client.open_port(port);
  }

  /** Connections that are open stay open. */
  closePort(port: number): void {
    this.#tcpPorts.delete(port);
    this.#client.close_port(port);
  }

  #add(id: number, local: Endpoint, remote: Endpoint): Connection {
    const connection = new LinkConnection(this, id, local, remote);
    this.#connections.set(id, connection);
    // Something may have arrived already.
    connection.update();
    return connection;
  }

  // --- For LinkConnection -----------------------------------------------------------

  state(id: number): number {
    return this.#client.state(id);
  }

  /** Takes some of the data that has arrived. */
  read(id: number): Uint8Array {
    this.#client.tcp_read(id, LARGEST_CHUNK);
    this.#flushSoon();
    const data = this.#cargo;
    this.#cargo = NOTHING;
    return data;
  }

  /** Returns how much there was room for. */
  write(id: number, data: Uint8Array): number {
    this.#cargo = data;
    const count = this.#client.tcp_write(id);
    this.#cargo = NOTHING;
    this.#flushSoon();
    return count;
  }

  /** Throws away what still arrives. */
  ignore(id: number): void {
    this.#client.ignore(id);
    this.#flushSoon();
  }

  /** Nothing more will be written. */
  finish(id: number): void {
    this.#client.finish(id);
    this.#flushSoon();
  }

  /** Forgets a connection, and breaks it if it is not over. */
  release(id: number): void {
    if (!this.#connections.delete(id) || this.#isClosed) return;
    this.#client.release(id);
    this.#flushSoon();
  }

  // --- Packets -----------------------------------------------------------------------

  /** Sends UDP packets to one address, and receives those that come back from there. */
  datagrams({ address, port }: Endpoint, onError: (error: NetworkError) => void): DatagramFlow {
    const target = destination(address);
    if (this.#flows.size === MOST_FLOWS) throw new NetworkError('ENETUNREACH', 'Too many UDP flows are open');
    const own = this.#freePort();
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => this.#sendDatagram(own, target, port, data),
      close: () => void this.#flows.delete(own),
    };
    this.#flows.set(own, {
      receive: (data) => flow.onData?.(data),
      fail: (code) => onError(code === null ? new NetworkError('ENETUNREACH', 'cauldron-bridge is gone') : refusal(code, address)),
    });
    return flow;
  }

  /** Receives UDP packets at one of our ports. Calls `accept` for each new sender. */
  openDatagramPort(port: number, accept: (flow: DatagramFlow, from: Endpoint) => void): void {
    const flows = new Map<number, DatagramFlow>();
    const gateway = toNumber(this.#options.gateway);
    this.#udpPorts.set(port, (fromPort, data) => {
      let flow = flows.get(fromPort);
      if (!flow) {
        flow = {
          onData: null,
          send: (data) => this.#sendDatagram(port, gateway, fromPort, data),
          close: () => void flows.delete(fromPort),
        };
        flows.set(fromPort, flow);
        accept(flow, { address: PC, port: fromPort });
      }
      flow.onData?.(data);
    });
  }

  closeDatagramPort(port: number): void {
    this.#udpPorts.delete(port);
  }

  /** Whether somebody answers a ping. */
  async ping(address: string): Promise<boolean> {
    const target = destination(address);
    const ident = (this.#lastPing = (this.#lastPing % 65535) + 1);
    const { promise, resolve } = Promise.withResolvers<'answer' | 'silence' | number>();
    const timer = setTimeout(() => resolve('silence'), PING_TIMEOUT);
    this.#pings.set(ident, resolve);
    this.#client.ping(target, ident, 1);
    const result = await promise;
    clearTimeout(timer);
    this.#pings.delete(ident);
    if (result === PROHIBITED) throw blocked(address);
    return result === 'answer';
  }

  #sendDatagram(port: number, address: number, toPort: number, data: Uint8Array): void {
    // As in any network that is overloaded, packets get lost.
    if (this.#isClosed || data.length > this.#options.mtu || this.#socket.bufferedAmount > MOST_BUFFERED) return;
    this.#view().set(data, this.#input);
    this.#client.send_datagram(port, address, toPort, data.length);
  }

  #freePort(): number {
    do this.#lastPort = this.#lastPort === 65535 ? FIRST_OWN_PORT : this.#lastPort + 1;
    while (this.#flows.has(this.#lastPort));
    return this.#lastPort;
  }

  // --- The WebSocket and the wasm ------------------------------------------------------

  /** Handles a packet from the bridge. */
  receive(packet: ArrayBuffer): void {
    if (this.#isClosed || packet.byteLength > this.#options.mtu) return;
    this.#guard(() => {
      this.#view().set(new Uint8Array(packet), this.#input);
      this.#client.receive(packet.byteLength, performance.now());
    });
    this.#flushSoon();
  }

  /** Sends what is due once the events that are waiting now have been handled, so that they share packets. */
  #flushSoon(): void {
    if (this.#isFlushing || this.#isClosed) return;
    this.#isFlushing = true;
    this.#defer.schedule();
  }

  #flush(): void {
    this.#isFlushing = false;
    if (this.#isClosed) return;
    const now = performance.now();
    const room = Math.max(0, MOST_BUFFERED - this.#socket.bufferedAmount);
    let next = Infinity;
    this.#guard(() => void (next = this.#client.flush(now, room)));
    this.#setTimer(next === 0 ? now + CHECK_ROOM : next, now);
  }

  /** Makes sure that `#flush` runs at this time. A timer that fires too early does no harm, and setting one costs time. */
  #setTimer(at: number, now: number): void {
    if (at >= this.#timerAt && at !== Infinity) return;
    if (this.#timerAt !== Infinity) clearTimeout(this.#timer);
    this.#timerAt = at;
    if (at === Infinity) return;
    this.#timer = setTimeout(() => {
      this.#timerAt = Infinity;
      this.#flushSoon();
    }, Math.ceil(at - now));
  }

  /** Calls the wasm, and then acts on the notes that it caused. */
  #guard(call: () => void): void {
    try {
      call();
    } catch (error) {
      this.#options.onBroken(error as Error);
      return;
    }
    for (const act of this.#notes.splice(0)) act();
    for (const id of this.#changed.splice(0)) this.#connections.get(id)?.update();
  }

  /** What the wasm calls. bridge/client/src/exports.rs explains it. */
  #imports(): Record<string, (...numbers: number[]) => number | void> {
    return {
      send: (at, length) => this.#socket.send(this.#view().subarray(at, at + length)),
      take: (at, length) => void (this.#cargo = this.#view().slice(at, at + length)),
      give: (at, length) => {
        const data = this.#cargo.length > length ? this.#cargo.subarray(0, length) : this.#cargo;
        this.#view().set(data, at);
        return data.length;
      },
      changed: (id) => void this.#changed.push(id),
      accepted: (id, port, fromPort) => {
        this.#notes.push(() => {
          const accept = this.#tcpPorts.get(port);
          if (accept) accept(id, fromPort);
          else this.#client.release(id);
        });
      },
      datagram: (_address, fromPort, port, at, length) => {
        const data = this.#view().slice(at, at + length);
        // In a microtask, an error in somebody else's code cannot stop what happens here.
        if (port >= FIRST_OWN_PORT) queueMicrotask(() => this.#flows.get(port)?.receive(data));
        else queueMicrotask(() => this.#udpPorts.get(port)?.(fromPort, data));
      },
      pong: (_address, ident) => this.#pings.get(ident)?.('answer'),
      undelivered: (protocol, port, _address, _toPort, code) => {
        if (protocol === UDP) queueMicrotask(() => this.#flows.get(port)?.fail(code));
        else this.#pings.get(port)?.(code);
      },
      panicked: (at, length) => {
        throw new Error(new TextDecoder().decode(this.#view().slice(at, at + length)));
      },
    };
  }

  /** The memory of the wasm. When it grows, the old view becomes empty. */
  #view(): Uint8Array<ArrayBuffer> {
    if (this.#memory.length === 0) this.#memory = new Uint8Array(this.#client.memory.buffer as ArrayBuffer);
    return this.#memory;
  }

  /** The WebSocket is gone. Everything breaks. */
  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    clearTimeout(this.#timer);
    this.#defer.close();
    for (const connection of [...this.#connections.values()]) connection.fail();
    for (const flow of [...this.#flows.values()]) flow.fail(null);
    for (const answer of [...this.#pings.values()]) answer(NO_NETWORK);
    this.#connections.clear();
    this.#flows.clear();
  }
}

interface Flow {
  receive(data: Uint8Array): void;
  /** A code of ICMP, or null if the link is gone. */
  fail(code: number | null): void;
}

/** What the link tells a TCP connection. */
interface TcpEnd {
  /** Something has changed. */
  update(): void;
  /** The link is gone. */
  fail(): void;
}

/** One TCP connection, once it is open. */
class LinkConnection implements Connection, TcpEnd {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly closed: Promise<void>;
  readonly local: Endpoint;
  readonly remote: Endpoint;
  readonly reset = (): void => this.fail();

  readonly #link: BridgeLink;
  readonly #id: number;
  readonly #over: () => void;
  #source!: ReadableStreamDefaultController<Uint8Array>;
  #sink!: WritableStreamDefaultController;
  /** Somebody waits for data. */
  #isWanted = false;
  /** The part of a chunk that there was no room for, and whom to tell when it is gone. */
  #rest: { data: Uint8Array; done: () => void } | null = null;
  #hasReadAll = false;
  #hasWrittenAll = false;
  #isOver = false;

  constructor(link: BridgeLink, id: number, local: Endpoint, remote: Endpoint) {
    this.#link = link;
    this.#id = id;
    this.local = local;
    this.remote = remote;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.closed = promise;
    this.#over = resolve;
    this.readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => void (this.#source = controller),
        pull: () => {
          this.#isWanted = true;
          this.update();
        },
        cancel: () => {
          this.#hasReadAll = true;
          if (this.#isOver) return;
          this.#link.ignore(this.#id);
          this.update();
        },
      },
      // Nothing waits in the stream itself. What nobody has read yet has to hold up the sender.
      { highWaterMark: 0 },
    );
    this.writable = new WritableStream<Uint8Array>({
      start: (controller) => void (this.#sink = controller),
      write: (chunk) => {
        const count = this.#link.write(this.#id, chunk);
        if (count === chunk.length) return;
        return new Promise((done) => {
          this.#rest = { data: chunk.subarray(count), done };
          // The buffer has two ends. There may be room at its start.
          this.#writeRest();
        });
      },
      close: () => {
        this.#hasWrittenAll = true;
        this.#link.finish(this.#id);
      },
      abort: () => this.fail(),
    });
  }

  update(): void {
    if (this.#isOver) return;
    let state = this.#link.state(this.#id);
    if (this.#rest && state & ROOM) this.#writeRest();
    if (this.#isWanted && state & DATA) {
      this.#isWanted = false;
      this.#source.enqueue(this.#link.read(this.#id));
      state = this.#link.state(this.#id);
    }
    const hasFailed = state >> FAILURE_SHIFT !== 0;
    if (hasFailed) this.#failWriting();
    // What arrived before a failure can still be read, as on Linux.
    if (!this.#hasReadAll && !(state & DATA)) {
      if (state & END) this.#source.close();
      else if (hasFailed) this.#source.error(new NetworkError('ECONNRESET'));
      this.#hasReadAll = (state & END) !== 0 || hasFailed;
    }
    if (state & OVER && this.#hasReadAll) this.#end();
  }

  #writeRest(): void {
    const rest = this.#rest!;
    while (rest.data.length > 0) {
      const count = this.#link.write(this.#id, rest.data);
      if (count === 0) return;
      rest.data = rest.data.subarray(count);
    }
    this.#rest = null;
    rest.done();
  }

  #failWriting(): void {
    if (this.#hasWrittenAll) return;
    this.#hasWrittenAll = true;
    this.#sink.error(new NetworkError('ECONNRESET'));
    this.#rest?.done();
    this.#rest = null;
  }

  /** Breaks the connection, for both sides. */
  fail(): void {
    if (this.#isOver) return;
    this.#failWriting();
    if (!this.#hasReadAll) this.#source.error(new NetworkError('ECONNRESET'));
    this.#hasReadAll = true;
    this.#end();
  }

  #end(): void {
    this.#isOver = true;
    this.#link.release(this.#id);
    this.#over();
  }
}

/** Runs a function as soon as the events that are waiting now have been handled. */
class Deferred {
  readonly schedule: () => void;
  readonly close: () => void;

  constructor(run: () => void) {
    if (typeof setImmediate === 'function') {
      this.schedule = () => void setImmediate(run);
      this.close = () => {};
      return;
    }
    // Browsers make timers wait for 4 ms. A message to ourselves comes at once.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = run;
    this.schedule = () => port2.postMessage(null);
    this.close = () => port1.close();
  }
}

/** Returns where an address leads on the bridge's side. Fails if it cannot lead anywhere. */
function destination(address: string): number {
  if (address === HOST_ADDRESS) return toNumber(PC);
  if (isV6(address)) throw new NetworkError('ENETUNREACH', 'cauldron-bridge has no IPv6');
  // The bridge stays silent about packets to a group of computers, so nobody would find out why.
  const rule = RULES.check(address);
  if (rule && !rule.canAllow) throw blocked(address);
  return toNumber(address);
}

/** The error for something that the bridge does not allow. */
export function blocked(address: string): BlockedError {
  if (address === HOST_ADDRESS) {
    return new BlockedError({ address, what: 'this PC', option: `--allow ${PC}` });
  }
  // The bridge knows one more rule, which depends on the PC.
  const { what, canAllow } = RULES.check(address) ?? { what: "one of this PC's own addresses", canAllow: true };
  return new BlockedError({ address, what, option: canAllow ? `--allow ${address}` : null });
}

/** The error for a code of ICMP. */
function refusal(code: number, address: string): NetworkError {
  if (code === PROHIBITED) return blocked(address);
  return new NetworkError(code === NO_PORT ? 'ECONNREFUSED' : code === NO_NETWORK ? 'ENETUNREACH' : 'EHOSTUNREACH');
}

function toError(failure: number, address: string): NetworkError {
  if (failure >= UNREACHABLE) return refusal(failure - UNREACHABLE, address);
  return new NetworkError(({ [REFUSED]: 'ECONNREFUSED', [RESET]: 'ECONNRESET', [TIMED_OUT]: 'ETIMEDOUT' } as const)[failure] ?? 'ECONNRESET');
}

const nobodyWaits = () => new NetworkError('ETIMEDOUT', 'Nobody waits for it any more');

/** The wasm knows an address as one number. */
const toNumber = (address: string) => parseAddress(address)!.reduce((number, byte) => number * 256 + byte, 0);
