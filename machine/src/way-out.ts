// Ways out of the machine. A `WayOut` opens connections for containers, and
// knows nothing about containers itself. `Gateway` in outside.ts connects one to
// the network.
//
// | Implementation | Where                                                  |
// |----------------|--------------------------------------------------------|
// | `BridgeWayOut` | In a browser, through cauldron-bridge (way-out-bridge.ts) |
// | `NodeWayOut`   | In Node, with sockets of this PC, for tests            |

import { NetworkError, type Connection, type DatagramFlow, type Endpoint } from './gossamer.ts';

/**
 * The address of `host.docker.internal`, which is this PC as containers see it.
 * Docker Desktop uses the same one. A way out leads it to 127.0.0.1 on the PC,
 * if the user allows that.
 */
export const HOST_ADDRESS = '192.168.65.254';

export interface WayOut {
  /** Whether it works right now. cauldron-bridge can stop at any time. */
  readonly isUp: boolean;
  /** Why it is not up, and what the user can do about it. */
  readonly problem?: string;
  /** What the user starts with another option to change the rules. The default is cauldron-bridge. */
  readonly startedBy?: string;
  /** Resolves when it is clear whether it works, or after a moment. The page may only just have opened. */
  settled?(): Promise<void>;
  /** Called when a link starts or ends. Returns a function that stops watching. */
  watchLink?(changed: () => void): () => void;
  /** Opens a TCP connection. Fails with a `NetworkError`, and with a `BlockedError` if the rules forbid it. */
  connect(to: Endpoint, signal?: AbortSignal): Promise<Connection>;
  /** Sends UDP packets to one address, and receives those that come back from there. */
  datagrams(to: Endpoint, onError: (error: NetworkError) => void): DatagramFlow;
  /** The IPv4 addresses of a name. Fails with a `LookupError` or a `BlockedError`. */
  lookup(name: string): Promise<string[]>;
  /** Passes a DNS message on to the PC's name server. Fails with a `LookupError`. */
  query(message: Uint8Array): Promise<Uint8Array>;
  /** Whether somebody answers a ping. */
  ping(address: string): Promise<boolean>;
  /**
   * Opens a TCP port on the PC. Port 0 means any free one. While the way out is
   * not up, this waits until it is. Fails with EADDRINUSE if the port is taken
   * or ENETUNREACH if the link ends before the reply.
   */
  listen(at: Endpoint, accept: (connection: Connection) => void): Promise<Listener>;
  /** Opens a UDP port on the PC. Calls `accept` for each new sender. */
  listenDatagrams(at: Endpoint, accept: (flow: DatagramFlow, from: Endpoint) => void): Promise<Listener>;
  /** Ends everything that is open. */
  close(): void;
}

export interface Listener {
  readonly port: number;
  close(): void;
}

/** An address that the rules forbid, and how to allow it. */
export interface BlockedAddress {
  address: string;
  /** Completes the sentence "ADDRESS is …". */
  what: string;
  /** The option of the command line that allows it, or null if nothing does. */
  option: string | null;
}

/** ENOTFOUND: there is no such name. ENETUNREACH: no name server answers. EAGAIN: one has answered, but does not know. */
export type LookupErrorCode = 'ENOTFOUND' | 'ENETUNREACH' | 'EAGAIN';

/** The rules forbid this address. A program sees "No route to host", as behind a firewall. */
export class BlockedError extends NetworkError {
  readonly blocked: BlockedAddress;

  constructor(blocked: BlockedAddress) {
    super('EHOSTUNREACH', describeBlocked(blocked));
    this.name = 'BlockedError';
    this.blocked = blocked;
  }
}

export class LookupError extends Error {
  readonly code: LookupErrorCode;

  constructor(code: LookupErrorCode, message: string = code) {
    super(message);
    this.name = 'LookupError';
    this.code = code;
  }
}

function describeBlocked({ address, what, option }: BlockedAddress): string {
  return `${address} is ${what}, which containers may not reach.${option ? ` To allow it, use ${option}` : ''}`;
}
