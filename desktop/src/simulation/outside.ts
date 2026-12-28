// What the stand-in finds outside. The machine's own gateway decides where a connection goes. Without
// cauldron-bridge, port 80 leads to a web proxy, and the rest is refused. With it, everything leads to
// the PC. All websites are played.

import { Network } from '../../../core/web/network.ts';
import type { ApiRequest, ApiResponse } from '@cauldron/api-client';
import type { BridgeAddress } from '../../../machine/src/machine.ts';
import { readReply, TYPE, writeQuery } from '../../../machine/src/dns-message.ts';
import type { StubGossamer } from '../../../machine/src/gossamer-stub.ts';
import type { Connection } from '../../../machine/src/gossamer.ts';
import type { OpenPorts } from '../../../machine/src/open-ports.ts';
import { Gateway, type WebProxy } from '../../../machine/src/outside.ts';
import { RuntimeError, type ContainerSpec } from '../../../machine/src/types.ts';
import type { WayOut } from '../../../machine/src/way-out.ts';
import { Pc } from './pc.ts';

const ANSWER_AFTER = 40;

async function playWebsite({ readable, writable }: Pick<Connection, 'readable' | 'writable'>, host: string): Promise<void> {
  const [reader, writer] = [readable.getReader(), writable.getWriter()];
  try {
    let request = '';
    while (!request.includes('\r\n\r\n')) {
      const { value, done } = await reader.read();
      if (done) return;
      request += new TextDecoder().decode(value);
    }
    await new Promise((resolve) => setTimeout(resolve, ANSWER_AFTER));
    const [, method, path = '/'] = /^(\S+) (\S+)/.exec(request) ?? [];
    const name = host || (path.split('/')[2] ?? '');
    const page = `<!doctype html>\n<title>${name}</title>\n<p>The stand-in plays ${name}.\n`;
    const head = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${page.length}\r\nConnection: close\r\n\r\n`;
    await writer.write(new TextEncoder().encode(method === 'HEAD' ? head : head + page));
    await writer.close();
  } catch {
    // The program has gone away.
  }
}

const websites: WebProxy = { handleConnection: (connection) => playWebsite(connection, connection.destination?.host ?? '') };

export class Outside {
  readonly pc = new Pc((connection, host) => void playWebsite(connection, host));
  readonly #network: StubGossamer;
  readonly #gateway: Gateway;
  /** The engine's own part for `/cauldron/v1/network`. */
  readonly #part = new Network();
  #way: WayOut | null = null;
  /** Called whenever `openPorts` has changed, see `OpenPortsOptions.onChange`. */
  onPorts?: (isMoved: boolean) => void;

  constructor(network: StubGossamer) {
    this.#network = network;
    this.#gateway = new Gateway(network, {
      scry: websites,
      onRefused: (refusal) => this.#part.refuse(refusal),
      onPorts: (isMoved, problems) => {
        this.#part.tellPorts(this.openPorts.list(), problems);
        this.onPorts?.(isMoved);
      },
    });
    network.outside = this.#gateway;
    void this.#part.start(forgetful, {
      useBridge: (address) => this.#useBridge(address),
      openPort: async (container, port) => this.openPorts.request(container, port),
      closePort: async (container, port) => this.openPorts.takeBack(container, port),
    });
  }

  /** All that lead into containers now. */
  get openPorts(): OpenPorts {
    return this.#gateway.openPorts;
  }

  /** What takes connections outside now. */
  get carrier(): 'scry' | 'cauldron-bridge' {
    return this.#way ? 'cauldron-bridge' : 'scry';
  }

  /** What Gossamer's name server says to a container. Undefined if there is no such name. */
  async lookup(container: string, name: string): Promise<string | undefined> {
    const reply = readReply(await this.#network.program(container).query('127.0.0.11', 53, writeQuery(name, TYPE.A)));
    return reply.records.find(({ type }) => type === TYPE.A)?.data;
  }

  /** Opens the ports of a container that starts. */
  async start({ id, ports, openPorts = false }: ContainerSpec): Promise<void> {
    this.#network.shareLoopback(id, openPorts);
    if (openPorts) this.openPorts.follow(id);
    await this.openPorts.publish(id, ports).catch((error: Error) => {
      throw new RuntimeError('failed', error.message);
    });
  }

  /** The container has ended, and can start again. */
  end(container: string): void {
    this.openPorts.end(container);
  }

  forget(container: string): void {
    this.openPorts.forget(container);
  }

  /** Undefined for all other requests. */
  async answer({ method, path, body }: ApiRequest): Promise<ApiResponse | undefined> {
    if (!path.startsWith('/cauldron/v1/network')) return undefined;
    const answer = await this.#part.request(method, path, typeof body === 'string' ? body : '');
    return { status: answer.status, headers: { 'content-type': 'application/json' }, body: answer.body ?? new Blob().stream() };
  }

  async #useBridge(address: BridgeAddress | null): Promise<void> {
    this.#way?.close();
    this.#way =
      address &&
      this.pc.link(address, (state) => {
        if (state.status === 'on') this.#gateway.bridgeAnswers();
        this.#part.tell(state);
      });
    this.#gateway.bridge = this.#way;
    if (!address) this.#part.tell(null);
  }

  close(): void {
    this.#way?.close();
    this.#gateway.close();
  }
}

/** The stand-in forgets everything together with the page, and so it does with the bridge. */
const forgetful = {
  used: async () => 0,
  list: async () => [],
  open: async () => 0,
  size: () => 0,
  read: () => 0,
  write: () => {},
  resize: () => {},
  flush: () => {},
  close: () => {},
  rename: async () => {},
  delete: async () => {},
};
