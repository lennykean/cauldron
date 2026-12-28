// The user's PC, as the stand-in plays it: cauldron-bridge, what it reaches, and a browser next to
// the page. At first nobody has started the bridge. `startBridge` does what a command in a terminal does.

import type { BridgeAddress, BridgeState } from '../../../machine/src/machine.ts';
import { AddressPolicy } from '../../../machine/src/addresses.ts';
import { CODE, readQuery, writeAnswer } from '../../../machine/src/dns-message.ts';
import { createConnection } from '../../../machine/src/gossamer-stub.ts';
import { NetworkError, type Connection, type DatagramFlow, type Endpoint } from '../../../machine/src/gossamer.ts';
import { BRIDGE_URL } from '../../../machine/src/way-out-bridge.ts';
import { BlockedError, HOST_ADDRESS, LookupError, type Listener, type WayOut } from '../../../machine/src/way-out.ts';

/** Answers whatever containers want outside. */
export type Internet = (connection: Connection, host: string, port: number) => void;

interface Bridge {
  url: string;
  /** Undefined takes every token, as if it was started with the one that the page shows. */
  token: string | undefined;
  rules: AddressPolicy;
}

/** A command in a terminal, and the page looks for the bridge now and then. */
const LOOKS_EVERY = 400;
const TAKES = 250;

export class Pc {
  readonly #internet: Internet;
  readonly #links = new Set<BridgeLink>();
  /** Ports that other programs listen on. */
  readonly taken = new Set<number>();
  bridge: Bridge | undefined;

  constructor(internet: Internet) {
    this.#internet = internet;
  }

  /** `allow` is for the option with this name. */
  startBridge({ url = BRIDGE_URL, token, allow = [] }: { url?: string; token?: string; allow?: string[] } = {}): void {
    this.bridge = { url, token, rules: new AddressPolicy({ allow }) };
  }

  stopBridge(): void {
    this.bridge = undefined;
    for (const link of this.#links) link.lost();
  }

  /** The page wants to use the bridge from now on. */
  link(address: BridgeAddress, onChange: (state: BridgeState) => void): BridgeLink {
    const link = new BridgeLink(this, this.#internet, address, onChange, () => this.#links.delete(link));
    this.#links.add(link);
    return link;
  }

  /** What a browser of this PC gets from `http://localhost:PORT`. */
  async visit(port: number, path = '/'): Promise<string> {
    const accept = [...this.#links].flatMap((link) => link.accept(port) ?? [])[0];
    if (!accept) throw new NetworkError('ECONNREFUSED');
    const [browser, visitor] = createConnection({ address: '127.0.0.1', port: 49152 + Math.floor(Math.random() * 16000) }, { address: '127.0.0.1', port });
    accept(visitor);
    const writer = browser.writable.getWriter();
    await writer.write(new TextEncoder().encode(`GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`));
    return new Response(browser.readable as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  }
}

interface OpenPort {
  port: number;
  accept(connection: Connection): void;
  opened: PromiseWithResolvers<Listener>;
}

/** The page's end. Like the real one, it looks again until the bridge is there, and gives up when the token is wrong. */
class BridgeLink implements WayOut {
  readonly #pc: Pc;
  readonly #internet: Internet;
  readonly #address: BridgeAddress;
  readonly #onChange: (state: BridgeState) => void;
  readonly #onClose: () => void;
  readonly #ports = new Set<OpenPort>();
  /** By address. */
  readonly #names = new Map<string, string>();
  #state: BridgeState = { status: 'connecting', problem: null, message: 'Connecting to cauldron-bridge.' };
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(pc: Pc, internet: Internet, address: BridgeAddress, onChange: (state: BridgeState) => void, onClose: () => void) {
    this.#pc = pc;
    this.#internet = internet;
    this.#address = address;
    this.#onChange = onChange;
    this.#onClose = onClose;
    this.#lookAgain(TAKES);
  }

  get isUp(): boolean {
    return this.#state.status === 'on';
  }

  get problem(): string {
    return this.#state.message;
  }

  accept(port: number): OpenPort['accept'] | undefined {
    return this.isUp ? [...this.#ports].find((each) => each.port === port)?.accept : undefined;
  }

  lost(): void {
    if (!this.isUp) return;
    this.#say({ status: 'connecting', problem: null, message: 'cauldron-bridge has stopped. Connecting again.' });
    this.#lookAgain(LOOKS_EVERY);
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#onClose();
  }

  #lookAgain(after: number): void {
    this.#timer = setTimeout(() => this.#look(), after);
  }

  #look(): void {
    const { bridge } = this.#pc;
    const { url = BRIDGE_URL, token } = this.#address;
    if (bridge?.url !== url) {
      this.#say({ status: 'off', problem: 'unreachable', message: 'cauldron-bridge does not answer. Either it is not running, or it does not allow this page.' });
      this.#lookAgain(LOOKS_EVERY);
    } else if (bridge.token !== undefined && bridge.token !== token) {
      this.#say({ status: 'off', problem: 'wrongToken', message: 'cauldron-bridge does not accept this token. Use the one that it printed when it started.' });
    } else {
      this.#say({ status: 'on', problem: null, message: 'Containers can reach the internet through cauldron-bridge.' });
      for (const port of [...this.#ports]) this.#open(port);
    }
  }

  #say(state: BridgeState): void {
    if (state.message === this.#state.message) return;
    this.#state = state;
    this.#onChange(state);
  }

  // --- What containers do --------------------------------------------------------------------

  async lookup(name: string): Promise<string[]> {
    if (!name.includes('.')) throw new LookupError('ENOTFOUND');
    // The same name always has the same address, somewhere on the internet.
    const sum = [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 7);
    const address = `93.184.${(sum >>> 8) & 255}.${(sum & 253) + 1}`;
    this.#names.set(address, name);
    return [address];
  }

  async query(message: Uint8Array): Promise<Uint8Array> {
    const query = readQuery(message);
    if (!query || query === 'badFormat') throw new LookupError('EAGAIN');
    return writeAnswer(query, { code: CODE.ok }, 512);
  }

  async ping(address: string): Promise<boolean> {
    this.#check(address);
    return true;
  }

  async connect(to: Endpoint): Promise<Connection> {
    this.#check(to.address);
    const [here, there] = createConnection({ address: '192.168.1.20', port: 50_000 }, to);
    this.#internet(there, this.#names.get(to.address) ?? to.address, to.port);
    return here;
  }

  /** Nobody answers. */
  datagrams({ address }: Endpoint): DatagramFlow {
    this.#check(address);
    return { onData: null, send: () => {}, close: () => {} };
  }

  #check(address: string): void {
    const rules = this.#pc.bridge?.rules;
    if (!this.isUp || !rules) throw new NetworkError('ENETUNREACH', this.problem);
    if (address === HOST_ADDRESS) {
      if (!rules.allows('127.0.0.1')) throw new BlockedError({ address, what: 'this PC', option: '--allow 127.0.0.1' });
      return;
    }
    const blocked = rules.check(address);
    if (blocked) throw new BlockedError({ address, what: blocked.what, option: blocked.canAllow ? `--allow ${address}` : null });
  }

  // --- Ports on the PC -----------------------------------------------------------------------

  listen({ port }: Endpoint, accept: (connection: Connection) => void): Promise<Listener> {
    const open: OpenPort = { port, accept, opened: Promise.withResolvers() };
    this.#ports.add(open);
    if (this.isUp) this.#open(open);
    return open.opened.promise;
  }

  /** Nobody on this PC sends packets. */
  async listenDatagrams({ port }: Endpoint): Promise<Listener> {
    return { port, close: () => {} };
  }

  #open(port: OpenPort): void {
    if (!this.#pc.taken.has(port.port)) return port.opened.resolve({ port: port.port, close: () => this.#ports.delete(port) });
    this.#ports.delete(port);
    port.opened.reject(new NetworkError('EADDRINUSE'));
  }
}
