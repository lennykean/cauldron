/**
 * What connects containers with the outside, for the engine's clients: whether cauldron-bridge is on, which ports lead
 * into containers, and what containers could not reach. These are the requests below `/cauldron/v1/network`, which
 * docs/docker-api.md describes.
 */

import type { BridgeAddress, BridgeState, Machine, OpenPort, PortProblem, Refusal, RequestedPort } from '../../machine/src/machine.ts';
import { whyNotOpen } from '../../machine/src/not-open.ts';
import type { Part, PartAnswer } from '../dist/web/wci_core_web.js';
import { recall, remember, replaceValue, type SettingsStorage } from './stored-value.ts';

/** The stores with what somebody has chosen, so that it is the same when the page comes back. */
const BRIDGE = 'bridge';
const PORTS = 'ports';
/** Where cauldron-bridge listens if nobody wants anything else. */
const USUAL_URL = 'ws://127.0.0.1:22853/';
/** Limit for ordinary refusals and saved forwards, separately. */
const MOST = 100;
/** Where the engine's page is from. cauldron-bridge has to allow it. Nothing outside of browsers. */
const ORIGIN = globalThis.origin && globalThis.origin !== 'null' ? globalThis.origin : null;

const PATH = '/cauldron/v1/network';

/** What the machine can do about the network. The stand-ins do not have that. */
type Ways = Partial<Pick<Machine, 'useBridge' | 'openPort' | 'openPortsAgain' | 'closePort'>>;

type Forward = RequestedPort & { unsaved?: true };
type Report = { order: number; refusal: Refusal & { time: number } };

const bindingOf = ({ container, port, protocol = 'tcp' }: Pick<Refusal, 'container' | 'port' | 'protocol'>) => `${container} ${port} ${protocol}`;

interface Choice {
  /** Null if somebody has turned the bridge off. */
  address: BridgeAddress | null;
  /** The page had a bridge of its own, and this is what somebody wanted instead. */
  insteadOfOwn: boolean;
}

/** The bridge that the page's server has started, if there is one. The server adds the token. */
export async function findOwnBridge(url: string): Promise<BridgeAddress | null> {
  // Other servers may answer with some page.
  const isThere = await fetch(url).then(({ status }) => status === 204, () => false);
  return isThere ? { url: url.replace(/^http/, 'ws'), token: '', startedBy: 'the server of this page' } : null;
}

export class Network implements Part {
  #bridge: BridgeState | null = null;
  /** The one that is in use, or that the machine looks for. */
  #address: BridgeAddress | null = null;
  /** The one that comes with the page. */
  #own: BridgeAddress | null = null;
  /** Those that lead into containers now. */
  #ports: OpenPort[] = [];
  /** Active bind failures, independent of the last 100 network refusals. */
  #problems: PortProblem[] = [];
  /** What clients have opened. Some of these containers may be gone. */
  #requested: Forward[] = [];
  #refused: Report[] = [];
  /** A failed bind is reported once and can outlive the entire refusal history. */
  readonly #portRefusals = new Map<string, Report>();
  #version = 0;
  /** Resolves at the next change. */
  #next = Promise.withResolvers<void>();
  #storage: SettingsStorage | undefined;
  #machine: Ways = {};
  #canPull?: () => boolean;
  /** Changes wait for each other. */
  #last: Promise<unknown> = Promise.resolve();

  /** Turns on the bridge that comes with the page, or what somebody has chosen instead, and opens ports again. */
  async start(storage: SettingsStorage, machine: Ways, own: BridgeAddress | null = null, canPull?: () => boolean): Promise<void> {
    this.#canPull = canPull;
    this.#storage = storage;
    this.#machine = machine;
    this.#own = own;
    // Browsers say when this PC has a network again.
    globalThis.addEventListener?.('online', () => {
      this.#refused = this.#refused.filter(({ refusal }) => refusal.reason !== 'noNetwork');
      this.#changed();
    });
    if (!machine.useBridge) return;
    this.#requested = (await recall(storage, PORTS)) ?? [];
    if (this.#requested.length) await machine.openPortsAgain?.(this.#requested);
    const choice = await recall<Choice>(storage, BRIDGE);
    // A choice from before the page had one of its own does not count any more.
    const address = choice && (choice.insteadOfOwn || !own) ? choice.address : own;
    if (address) await this.#change(address);
  }

  /** From now on, also after the page was closed. */
  useBridge(address: BridgeAddress | null): Promise<void> {
    return this.#inTurn(async () => {
      await this.#change(address);
      await remember(this.#storage!, BRIDGE, address === this.#own ? null : { address, insteadOfOwn: this.#own !== null });
    });
  }

  #inTurn<T>(change: () => Promise<T>): Promise<T> {
    const done = this.#last.then(change);
    this.#last = done.catch(() => {});
    return done;
  }

  /** A new choice is already connecting even if the machine is still replacing the old link. */
  get bridgeUp(): boolean {
    return this.#bridge?.status === 'on';
  }

  /** The machine says how the bridge is. */
  tell(state: BridgeState | null): void {
    // Now containers reach more. The machine says it again if they still do not reach something.
    if (state?.status === 'on') this.#refused = [];
    this.#bridge = state;
    this.#changed();
  }

  /** The machine says which ports lead into containers now. */
  tellPorts(ports: OpenPort[], problems?: PortProblem[]): void {
    this.#ports = ports;
    this.#problems = problems ?? ports.filter(({ openedBy, onThisPc }) => openedBy === 'settings' && onThisPc === 'inUse')
      .map(({ container, hostPort }) => ({ container, port: hostPort, protocol: 'tcp', why: 'inUse' }));
    const stillClosed = new Set(this.#problems.map(bindingOf));
    for (const key of this.#portRefusals.keys()) if (!stillClosed.has(key)) this.#portRefusals.delete(key);
    this.#changed();
  }

  /** The machine says what a container could not reach. */
  refuse(refusal: Refusal): void {
    // Different reports can share the same millisecond.
    const report = { order: this.#version, refusal: { ...refusal, time: Date.now() } };
    if (refusal.reason === 'portInUse') this.#portRefusals.set(bindingOf(refusal), report);
    else this.#refused = [...this.#refused, report].slice(-MOST);
    this.#changed();
  }

  /** By container: why published ports do not lead there from this PC. For whoever has just typed `docker run -p`. */
  closedPorts(): Record<string, string[]> {
    const all = [
      ...this.#problems.map(({ container, port, protocol, why }) => ({ container, message: whyNotOpen(port, why, protocol) })),
      ...Array.from(this.#portRefusals.values(), ({ refusal }) => refusal),
    ];
    return Object.fromEntries([...new Set(all.map(({ container }) => container))].map((id) => [id, [...new Set(all.filter(({ container }) => container === id).map(({ message }) => message))]]));
  }

  async request(method: string, path: string, body: string): Promise<PartAnswer> {
    const { pathname, searchParams } = new URL(path, 'http://engine');
    const action = pathname.slice(PATH.length);
    if (method === 'POST' && (action === '/open' || action === '/close')) return this.#changePort(action === '/open', body);
    if (action) return answer(404, { message: 'page not found' });
    if (method === 'POST') {
      const address = read(body, this.#own);
      if (typeof address === 'string') return answer(400, { message: address });
      if (!this.#machine.useBridge) return answer(501, { message: 'This machine cannot use cauldron-bridge' });
      await this.useBridge(address);
      return { status: 204, body: null };
    }
    if (method !== 'GET') return answer(405, { message: `There is no ${method} for ${pathname}` });
    return searchParams.get('stream') === '1' ? { status: 200, body: this.#follow() } : answer(200, this.#picture());
  }

  /** Opens a port of a container on this PC and in previews, or closes it again. */
  async #changePort(isOpen: boolean, body: string): Promise<PartAnswer> {
    const { container, port } = parse(body) ?? {};
    if (typeof container !== 'string' || !isPort(port)) return answer(400, { message: 'This needs the ID of a container, and a port' });
    if (!this.#machine.openPort || !this.#machine.closePort) return answer(501, { message: 'This machine cannot open ports' });
    try {
      return await this.#inTurn(() => this.#forward(container, port, isOpen));
    } catch (error) {
      const { kind, message } = error as { kind?: string; message: string };
      return answer(kind === 'notFound' ? 404 : 500, { message });
    }
  }

  async #forward(container: string, port: number, isOpen: boolean): Promise<PartAnswer> {
    const machine = this.#machine;
    const previous = this.#requested.find((other) => other.container === container && other.port === port);
    const others = this.#requested.filter((other) => other !== previous);
    if (isOpen && others.length >= MOST) return answer(409, { message: `At most ${MOST} forwards can be saved.` });
    const hostPort = isOpen ? await machine.openPort!(container, port) : await machine.closePort!(container, port);
    const requested: Forward[] = hostPort ? [...others, { container, port, hostPort }] : others;
    if (isOpen || (previous && !previous.unsaved)) {
      // A failed undo must remain removable, but saving another port must not make it permanent.
      const saved = requested.filter((request) => !request.unsaved);
      try {
        await replaceValue(this.#storage!, PORTS, saved.length ? saved : null);
      } catch (error) {
        try {
          if (hostPort && !previous) await machine.closePort!(container, port);
          else if (!isOpen && previous) {
            if (machine.openPortsAgain) await machine.openPortsAgain([previous]);
            else await machine.openPort!(container, port);
          }
        } catch (undo) {
          if (hostPort) this.#requested.push({ container, port, hostPort, unsaved: true });
          this.#changed();
          return answer(500, { code: 'forwardRollbackFailed', message: `Could not save or undo the forward: ${error}. ${undo}` });
        }
        throw error;
      }
    }
    this.#requested = requested;
    // Adding or removing an idle request does not change the machine's list of open ports.
    this.#changed();
    return hostPort ? answer(200, { hostPort }) : { status: 204, body: null };
  }

  async #change(address: BridgeAddress | null): Promise<void> {
    this.#address = address;
    // The machine tries to open all ports again, or none.
    this.#problems = [];
    this.#portRefusals.clear();
    // The machine only tells what comes after this.
    this.tell(address && { status: 'connecting', problem: null, message: 'Connecting to cauldron-bridge.' });
    await this.#machine.useBridge?.(address);
  }

  #changed(): void {
    this.#version++;
    this.#next.resolve();
    this.#next = Promise.withResolvers();
  }

  #picture() {
    const isOwn = this.#address === this.#own;
    const bridge = this.#bridge && { ...this.#bridge, own: isOwn, url: isOwn ? null : (this.#address?.url ?? null) };
    // The saved host number can belong to another container by now. Only open ports have a current one.
    const requested = this.#requested.length ? this.#requested.map(({ container, port, unsaved }) => ({ container, port, unsaved })) : undefined;
    const refused = [...this.#refused, ...this.#portRefusals.values()].sort((a, b) => a.order - b.order).map(({ refusal }) => refusal);
    return { ...(this.#canPull && { canPull: this.#canPull() }), origin: ORIGIN, own: this.#own !== null, bridge, ports: this.#ports, requested, refused };
  }

  /** Everything now, and again after each change. A slow client only gets the newest. */
  #follow(): ReadableStream<Uint8Array> {
    let seen = -1;
    const pull = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (seen === this.#version) await this.#next.promise;
      seen = this.#version;
      controller.enqueue(line(this.#picture()));
    };
    return new ReadableStream({ pull }, { highWaterMark: 0 });
  }
}

const line = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
const answer = (status: number, value: unknown): PartAnswer => ({ status, body: new Blob([line(value)]).stream() });

const isPort = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0 && Number(value) < 65_536;

/** Undefined if it is not an object in JSON. */
function parse(body: string): Record<string, unknown> | undefined {
  try {
    return Object(JSON.parse(body));
  } catch {
    return undefined;
  }
}

/** The address in the body of a request, or what is wrong with it. `own` is what somebody means who says nothing. */
function read(body: string, own: BridgeAddress | null): BridgeAddress | null | string {
  const request = parse(body);
  if (!request) return 'The body is not valid JSON';
  const { bridge } = request;
  if (bridge === null) return null;
  const { token, url } = (bridge ?? {}) as Record<string, unknown>;
  if (token === undefined && url === undefined && own) return own;
  if (typeof token !== 'string' || !token) return 'The bridge needs a token, or null turns it off';
  if (url === undefined || url === USUAL_URL) return { token };
  const isAddress = typeof url === 'string' && /^wss?:$/.test(URL.parse(url)?.protocol ?? '');
  return isAddress ? { token, url } : `${JSON.stringify(url)} is not the address of a WebSocket`;
}
