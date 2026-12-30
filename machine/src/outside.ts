// Where connections go that leave Gossamer, as docs/networking.md says:
//
// 1. To another container: the kernel joins the two ends, and nothing arrives here.
// 2. To Scry's own address: to Scry.
// 3. From Git to a server where Cauldron signs in: over HTTPS, with a login if it needs one (git-requests.ts).
// 4. Anywhere else, with cauldron-bridge on: through the bridge.
// 5. To port 80, with the bridge off: to Scry, which fetches the page through the browser.
// 6. Everything else fails at once, and the user learns why.
//
// A port that a container publishes is for the user, their PC and the project of this container. For all others, nobody
// listens there. It is open on the PC, too, so nothing may lead there through the bridge without the same question.
//
// It also answers name lookups (dns.ts). Ports that lead into containers are in open-ports.ts.

import { AddressPolicy, parseAddress } from './addresses.ts';
import { NameServer } from './dns.ts';
import type { GitRequests } from './git-requests.ts';
import {
  NetworkError,
  type Connection,
  type DatagramFlow,
  type Endpoint,
  type Lookup,
  type Gossamer,
  type OutgoingConnection,
  type OutgoingDatagram,
  type OutgoingPing,
  type Outside,
} from './gossamer.ts';
import { whyNotOpen } from './not-open.ts';
import { join, OpenPorts, type OpenPortsOptions, type PortProblem, type SavedPorts } from './open-ports.ts';
import { Placeholders, type SavedPlaceholders, SCRY_ADDRESS } from './placeholders.ts';
import type { Carrier } from './types.ts';
import { BlockedError, HOST_ADDRESS, type BlockedAddress, type WayOut } from './way-out.ts';

/** Something that did not work because of the network, for the user to see. */
export interface Refusal {
  container: string;
  /** The name of the project that the container belongs to. Only for `otherProject`. */
  project?: string | null;
  /** The name that the program looked up, or the address if there was no name. */
  host: string;
  /** Null if the program did not say. */
  port: number | null;
  /** Which published port did not open, for portInUse. */
  protocol?: 'tcp' | 'udp';
  /**
   * - `bridgeOff`: only cauldron-bridge can do this. If `blocked` has a rule, the bridge needs its option too.
   * - `blocked`: the rules of the bridge forbid it. `blocked` has the rule.
   * - `siteRefuses`: the site does not let web pages read this.
   * - `noNetwork`: the PC itself does not reach anything.
   * - `portInUse`: a published port did not open on the PC.
   * - `otherProject`: the port belongs to a container that this one may not reach.
   */
  reason: 'bridgeOff' | 'blocked' | 'siteRefuses' | 'noNetwork' | 'portInUse' | 'otherProject';
  blocked: BlockedAddress | null;
  /** What happened, such as "This app tried to reach api.stripe.com." */
  message: string;
  /** What the user can do, such as "Turn on cauldron-bridge to allow it." */
  advice: string;
}

/** Scry, as far as the gateway knows it. See scry/src/scry.ts. */
export interface WebProxy {
  handleConnection(connection: {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    destination?: { host?: string; port?: number };
    onEvent?: (event: { kind: string; host?: string; port?: number }) => void;
  }): Promise<void>;
}

/** Whether a container may reach a port that another one publishes. The names are only for the user. */
export interface PortAnswer {
  may: boolean;
  /** The project that asks. */
  project?: string | null;
  /** The one that has the port. */
  owner?: string | null;
  /** The person gets a question about it, so a notice would be the second one. */
  asks?: boolean;
}

export interface GatewayOptions {
  scry?: WebProxy | null;
  git?: GitRequests | null;
  bridge?: WayOut | null;
  /**
   * Asks for a port that the container `other` has on the PC. By default, everybody may reach everything, as in Docker.
   * It can take minutes, if a person has to answer. `signal` says that nobody waits for it any more.
   */
  askForPort?: (container: string, other: string, port: number, signal?: AbortSignal) => Promise<PortAnswer>;
  /** Once per failed bind. Repeated requests by programs report at most once a minute per place. */
  onRefused?: (refusal: Refusal) => void;
  /** Called when a port has opened or closed, see `OpenPortsOptions.onChange`. `openPorts` has them. */
  onPorts?: OpenPortsOptions['onChange'];
}

export interface SavedGateway {
  placeholders: SavedPlaceholders;
  ports: SavedPorts;
}

const REPORT_AGAIN = 60_000;
/** For each container, in that time. A port scan would have something to say about every address. */
const MOST_REPORTS = 50;

/** UDP has no end. A pair of addresses is forgotten after this time, as in Linux's firewall. */
const UNANSWERED_FLOW = 30_000;
const ANSWERED_FLOW = 120_000;
const MAX_FLOWS = 1000;

const HOST_NAMES = ['host.docker.internal', 'gateway.docker.internal'] as const;
const PUBLIC_ONLY = new AddressPolicy();

interface Flow {
  flow: DatagramFlow;
  /** Null until it is clear, and for a port that a container has published. */
  carrier: Carrier;
  /** The last packet that the program sent. Answers and errors go back through it. */
  last: OutgoingDatagram | null;
  isAnswered: boolean;
  usedAt: number;
}

export class Gateway implements Outside {
  readonly #gossamer: Gossamer;
  readonly #scry: WebProxy | null;
  readonly #git: GitRequests | null;
  readonly #placeholders: Placeholders;
  readonly #nameServer: NameServer;
  readonly #askForPort: NonNullable<GatewayOptions['askForPort']>;
  readonly #onRefused: (refusal: Refusal) => void;
  /** By container: when the user heard about a place. */
  readonly #reported = new Map<string, Map<string, number>>();
  readonly #flows = new Map<string, Flow>();
  /** Those that lead into containers. */
  readonly openPorts: OpenPorts;
  readonly #cleaner: ReturnType<typeof setInterval>;
  #bridge: WayOut | null = null;

  constructor(gossamer: Gossamer, { scry = null, git = null, bridge = null, askForPort = async () => ({ may: true }), onRefused = () => {}, onPorts }: GatewayOptions = {}) {
    this.#gossamer = gossamer;
    this.#scry = scry;
    this.#git = git;
    this.#askForPort = askForPort;
    this.#onRefused = onRefused;
    this.#placeholders = new Placeholders();
    this.#nameServer = new NameServer({
      gossamer,
      placeholders: this.#placeholders,
      own: {
        ...Object.fromEntries(HOST_NAMES.map((name) => [name, HOST_ADDRESS])),
        ...(scry ? { scry: SCRY_ADDRESS } : {}),
      },
      isServed: (container, name) => this.#git?.hostsOf(container).some((host) => host.split(':')[0] === name) ?? false,
      way: () => this.settled(),
      onRefused: (container, name, error) => this.#refused(container, name, null, error),
      onNoAnswer: (container, name) => this.#report(noNetwork(container, name, null)),
    });
    this.openPorts = new OpenPorts(gossamer, {
      onChange: onPorts,
      onNotOpen: (problem) => this.#portNotOpen(problem),
      joinFlows: (name, inner, outer) => this.#joinFlows(name, inner, outer),
    });
    this.#cleaner = setInterval(() => {
      this.#forgetIdleFlows();
      this.openPorts.tryAgain();
    }, 10_000);
    // In Node, this must not keep the program running.
    (this.#cleaner as { unref?: () => void }).unref?.();
    this.bridge = bridge;
  }

  get bridge(): WayOut | null {
    return this.#bridge;
  }

  /** The bridge answers, for the first time or again. It can have other rules now, so what it refuses is news. */
  bridgeAnswers(): void {
    this.#reported.clear();
    this.#nameServer.clearPending();
  }

  /**
   * Turns the bridge on, or off with null. Published ports of running containers
   * open or close with it. The caller closes the old one, which ends its connections.
   */
  set bridge(bridge: WayOut | null) {
    if (bridge === this.#bridge) return;
    this.#bridge = bridge;
    this.openPorts.bridge = bridge;
  }

  /** For a moment of the machine: the names that programs may have an address for, and the open ports. */
  save(): SavedGateway {
    return { placeholders: this.#placeholders.save(), ports: this.openPorts.save() };
  }

  restore({ placeholders, ports }: SavedGateway): void {
    this.#nameServer.clearPending();
    for (const key of [...this.#flows.keys()]) this.#endFlow(key);
    this.#placeholders.restore(placeholders);
    this.openPorts.restore(ports);
  }

  close(): void {
    clearInterval(this.#cleaner);
    this.#nameServer.close();
    this.openPorts.close();
    for (const key of [...this.#flows.keys()]) this.#endFlow(key);
  }

  /** The bridge, if it works. While it is connecting, this waits a moment, so that no container starts too early. */
  async settled(): Promise<WayOut | null> {
    const bridge = this.#bridge;
    await bridge?.settled?.();
    return bridge?.isUp ? bridge : null;
  }

  // --- TCP ------------------------------------------------------------------------

  connection(request: OutgoingConnection): void {
    void this.#connect(request);
  }

  async #connect(asked: OutgoingConnection): Promise<void> {
    let request = asked;
    const { container, to: { port }, signal } = request;
    // Somebody works in this container, and nothing listens there. On a PC, `localhost` has what containers publish.
    const isLocal = request.to.address.startsWith('127.') || request.to.address === '::1';
    const address = isLocal ? HOST_ADDRESS : this.#goal(container, request.to.address);
    const host = this.#hostOf(address, request.name);
    const git = this.#git?.hostsOf(container).length ? this.#git : null;
    const server = git?.serverAt(container, host, port) ?? null;
    if (git && (server || (address === SCRY_ADDRESS && port === 80))) {
      const connection = await git.take(request, server, request.accept());
      if (!connection) return;
      request = { ...request, accept: () => connection, refuse: () => connection.reset() };
    }
    const published = address === HOST_ADDRESS ? this.openPorts.forContainers('tcp', port) : null;
    if (published && !(await this.#mayReach(container, published.container, port, signal))) return request.refuse('ECONNREFUSED');
    if (address === SCRY_ADDRESS) {
      if (this.#scry && port === 80) this.#toScry(this.#scry, request, undefined);
      else request.refuse('ECONNREFUSED');
    } else if (published?.isMeant) {
      return this.#joinWith(request, host, this.#gossamer.connect(published.container, published.port, { published: port, loopback: published.loopback }));
    } else if (isLocal) {
      request.refuse('ECONNREFUSED');
    } else {
      const way = await this.settled();
      if (way) {
        request.carriedBy('cauldron-bridge');
        return this.#joinWith(request, host, this.#passOn(way, container, 'tcp', request.to.port, address, (to) => way.connect(to, signal), signal));
      }
      if (this.#scry && port === 80 && !ruleFor(address === HOST_ADDRESS ? address : host)) return this.#toScry(this.#scry, request, host);
      this.#refused(container, host, port, null);
      request.refuse('ENETUNREACH');
    }
  }

  /**
   * Opens something at a real address. A name can lead back to this PC, and somebody may have opened the port since the
   * program asked for it. So this looks last of all, and nothing may wait between that and `open`.
   */
  async #passOn<T>(way: WayOut, container: string, protocol: 'tcp' | 'udp', port: number, address: string, open: (to: Endpoint) => T, signal?: AbortSignal): Promise<Awaited<T>> {
    const real = await this.#realAddress(way, address);
    const there = isThisPc(real) ? this.openPorts.forContainers(protocol, port) : null;
    if (there && !(await this.#mayReach(container, there.container, port, signal))) throw NOBODY_LISTENS;
    return await open({ address: real, port });
  }

  async #mayReach(container: string, other: string, port: number, signal?: AbortSignal): Promise<boolean> {
    return (await this.refusal(container, other, port, signal)) === null;
  }

  /** Why a container does not reach a port that another one has on this PC, or null if it does. Its pages in the browser reach as much. */
  async refusal(container: string, other: string, port: number, signal?: AbortSignal): Promise<Pick<Refusal, 'message' | 'advice'> | null> {
    if (container === other) return null;
    const answer = await this.#askForPort(container, other, port, signal).catch(() => null);
    if (!answer) return { message: `Nobody can say whose port ${port} is.`, advice: 'Please try it again.' };
    if (answer.may) return null;
    const refusal = otherProject(container, port, answer);
    if (!answer.asks) this.#report(refusal);
    return { message: `${plain(answer.project ?? 'This app')} asked for port ${port} of this PC, which belongs to ${ownerIn(answer)}.`, advice: refusal.advice };
  }

  /** The gateway of a container's network is this PC, as with Docker. */
  #goal(container: string, address: string): string {
    return this.#gossamer.isGateway(container, address) ? HOST_ADDRESS : address;
  }

  async #joinWith(request: OutgoingConnection, host: string, opening: Promise<Connection>): Promise<void> {
    const { container, to, signal } = request;
    let remote: Connection;
    try {
      remote = await opening;
    } catch (error) {
      if (error instanceof BlockedError) this.#refused(container, host, to.port, error);
      else if (isOffline()) this.#report(noNetwork(container, host, to.port));
      return request.refuse(error instanceof NetworkError ? error.code : 'EHOSTUNREACH');
    }
    if (signal.aborted) return remote.reset();
    join(request.accept(), remote);
  }

  #toScry(scry: WebProxy, request: OutgoingConnection, host: string | undefined): void {
    const { container, to } = request;
    request.carriedBy('scry');
    const connection = request.accept();
    const { readable, writable } = connection;
    scry
      .handleConnection({
        readable,
        writable,
        destination: { host, port: to.port },
        onEvent: ({ kind, host = '', port = null }) => {
          if (kind === 'site-refuses') this.#report(siteRefuses(container, host));
          else if (kind === 'direct-https') this.#refused(container, host, port, null);
        },
      })
      .catch(() => connection.reset());
  }

  // --- UDP and ping ------------------------------------------------------------------

  datagram(packet: OutgoingDatagram): void {
    const { container, from, name } = packet;
    const to = { ...packet.to, address: this.#goal(container, packet.to.address) };
    const key = `${container} ${from.address} ${from.port} ${to.address} ${to.port}`;
    let entry = this.#flows.get(key);
    if (!entry) {
      const host = this.#hostOf(to.address, name);
      const onError = (error: Error) => {
        if (error instanceof BlockedError) this.#refused(container, host, to.port, error);
        else if (error === NO_WAY) this.#refused(container, host, to.port, null);
        this.#flows.get(key)?.last?.refuse(error instanceof NetworkError ? error.code : 'EHOSTUNREACH');
        this.#endFlow(key);
      };
      const onWay = () => {
        entry!.carrier = 'cauldron-bridge';
        entry!.last?.carriedBy(entry!.carrier);
      };
      entry = this.#addFlow(key, laterFlow(this.#openFlow(container, to, onWay, onError), onError));
      entry.flow.onData = (data) => {
        entry!.isAnswered = true;
        entry!.usedAt = Date.now();
        entry!.last?.reply(data);
      };
    }
    entry.last = packet;
    entry.usedAt = Date.now();
    if (entry.carrier) packet.carriedBy(entry.carrier);
    entry.flow.send(packet.data);
  }

  async #openFlow(container: string, to: Endpoint, onWay: () => void, onError: (error: Error) => void): Promise<DatagramFlow> {
    const published = to.address === HOST_ADDRESS ? this.openPorts.forContainers('udp', to.port) : null;
    if (published) {
      if (!(await this.#mayReach(container, published.container, to.port))) throw NOBODY_LISTENS;
      return this.#gossamer.datagrams(published.container, published.port, { published: to.port });
    }
    const way = await this.settled();
    if (!way) throw NO_WAY;
    onWay();
    return this.#passOn(way, container, 'udp', to.port, to.address, (real) => way.datagrams(real, onError));
  }

  async ping({ container, address, name }: OutgoingPing): Promise<boolean> {
    if (address === SCRY_ADDRESS) return this.#scry !== null;
    // Whoever asks this is running on it.
    if (this.#goal(container, address) === HOST_ADDRESS) return true;
    const way = await this.settled();
    const host = this.#hostOf(address, name);
    if (!way) {
      this.#refused(container, host, null, null);
      return false;
    }
    try {
      return await way.ping(await this.#realAddress(way, address));
    } catch (error) {
      if (error instanceof BlockedError) this.#refused(container, host, null, error);
      return false;
    }
  }

  #addFlow(key: string, flow: DatagramFlow): Flow {
    if (this.#flows.size >= MAX_FLOWS) this.#endFlow(this.#flows.keys().next().value!);
    const entry: Flow = { flow, carrier: null, last: null, isAnswered: false, usedAt: Date.now() };
    this.#flows.set(key, entry);
    return entry;
  }

  /** Packets between a container and somebody who sends to one of its published ports. */
  #joinFlows(name: string, inner: DatagramFlow, outer: DatagramFlow): void {
    const entry = this.#addFlow(name, {
      onData: null,
      send: () => {},
      close: () => {
        inner.close();
        outer.close();
      },
    });
    outer.onData = (data) => {
      entry.usedAt = Date.now();
      inner.send(data);
    };
    inner.onData = (data) => {
      entry.isAnswered = true;
      entry.usedAt = Date.now();
      outer.send(data);
    };
  }

  #endFlow(key: string): void {
    this.#flows.get(key)?.flow.close();
    this.#flows.delete(key);
  }

  #forgetIdleFlows(): void {
    for (const [key, { isAnswered, usedAt }] of this.#flows) {
      if (Date.now() - usedAt > (isAnswered ? ANSWERED_FLOW : UNANSWERED_FLOW)) this.#endFlow(key);
    }
  }

  // --- Names ------------------------------------------------------------------------

  lookup(lookup: Lookup): Promise<Uint8Array | null> {
    return this.#nameServer.lookup(lookup);
  }

  /** What to call an address when talking to the user, or to Scry. */
  #hostOf(address: string, name: string | null): string {
    return this.#placeholders.nameOf(address) ?? name ?? (address === HOST_ADDRESS ? HOST_NAMES[0] : address);
  }

  /** A program may have a placeholder from the time before the bridge was turned on. */
  async #realAddress(way: WayOut, address: string): Promise<string> {
    const name = this.#placeholders.nameOf(address);
    if (name === null) return address;
    const [real] = await way.lookup(name);
    if (!real) throw new NetworkError('EHOSTUNREACH', `${name} has no address`);
    return real;
  }

  // --- Telling the user ----------------------------------------------------------------

  #refused(container: string, name: string, port: number | null, error: BlockedError | null): void {
    const host = plain(name);
    const isHost = host === HOST_ADDRESS || (HOST_NAMES as readonly string[]).includes(host);
    const rule = error?.blocked ?? ruleFor(isHost ? HOST_ADDRESS : host);
    const place = isHost ? `this PC (${host})` : rule && rule.address !== host ? `${host} (${rule.address})` : host;
    // 80 and 443 are what everybody expects.
    const at = port === null || port === 80 || port === 443 ? '' : ` on port ${port}`;
    this.#report({
      container,
      host,
      port,
      reason: error ? 'blocked' : 'bridgeOff',
      blocked: rule,
      message: `This app tried to reach ${place}${at}${rule && !isHost ? `, which is ${rule.what}` : ''}.`,
      advice: this.#advice(rule, error !== null),
    });
  }

  #advice(rule: BlockedAddress | null, isBlocked: boolean): string {
    if (rule && !rule.option) return 'Nothing can be there.';
    if (isBlocked) return `To allow it, start ${this.#bridge?.startedBy ?? 'cauldron-bridge'} with ${rule!.option}.`;
    if (this.#bridge) return this.#bridge.problem ?? 'cauldron-bridge does not answer. Check whether it still runs.';
    return rule ? `To allow it, turn on cauldron-bridge, started with ${rule.option}.` : 'Turn on cauldron-bridge to allow it.';
  }

  #portNotOpen({ container, port, protocol, why }: PortProblem): void {
    const isInUse = why === 'inUse';
    this.#onRefused({
      container,
      host: 'localhost',
      port,
      protocol,
      reason: 'portInUse',
      blocked: null,
      message: whyNotOpen(port, why, protocol),
      advice: isInUse ? 'Stop the other program or publish another port.' : 'Publish another port.',
    });
  }

  #report(refusal: Refusal): void {
    const { container, reason, host, port } = refusal;
    const place = `${reason} ${host} ${port}`;
    if (this.#reported.size > 1000) this.#reported.clear();
    const places = this.#reported.get(container) ?? new Map<string, number>();
    this.#reported.set(container, places);
    for (const [place, at] of places) if (Date.now() - at >= REPORT_AGAIN) places.delete(place);
    if (places.has(place) || places.size >= MOST_REPORTS) return;
    places.set(place, Date.now());
    this.#onRefused(refusal);
  }
}

/** There is no way out at all. */
const NO_WAY = new NetworkError('ENETUNREACH', 'Nothing outside can be reached');
/** The program learns no more than that. */
const NOBODY_LISTENS = new NetworkError('ECONNREFUSED', 'Connection refused');

/** Names can lead to any of them. 0.0.0.0 is this PC as well, for a program that connects there. */
const isThisPc = (address: string): boolean => address === HOST_ADDRESS || /^(127|0)\./.test(address);

/**
 * A name in DNS can be any text, and whoever shows it to the user may take it for something else: VS Code makes a link
 * of `[text](command:…)`.
 */
const plain = (host: string) => host.replace(/[^\w.:-]/g, '?');

const ownerIn = ({ owner }: PortAnswer) => (owner ? plain(owner) : 'a container without an environment');

function otherProject(container: string, port: number, answer: PortAnswer): Refusal {
  const { project, owner } = answer;
  const access = `click ${project ? plain(project) : 'the environment name'} at the top left, then Access`;
  return {
    container,
    project,
    host: HOST_NAMES[0],
    port,
    reason: 'otherProject',
    blocked: null,
    message: `This app tried to reach port ${port} of this PC, which ${ownerIn(answer)} publishes.`,
    advice: owner
      ? `To allow it, ${access}.`
      : `Start that container in a terminal in ${project ? plain(project) : 'this environment'}. To allow access to everything instead, ${access}.`,
  };
}

function siteRefuses(container: string, name: string): Refusal {
  const host = plain(name);
  return {
    container,
    host,
    port: 443,
    reason: 'siteRefuses',
    blocked: null,
    // Some let pages read other addresses, such as npm's packages, but not everything.
    message: `This app tried to load something from ${host} that web pages may not read.`,
    advice: 'Turn on cauldron-bridge to allow it.',
  };
}

/** Only browsers say this. They can be wrong when they say that there is a network, but not the other way round. */
const isOffline = () => globalThis.navigator?.onLine === false;

function noNetwork(container: string, name: string, port: number | null): Refusal {
  const host = plain(name);
  return {
    container,
    host,
    port,
    reason: 'noNetwork',
    blocked: null,
    message: `This app could not reach ${host}.`,
    advice: isOffline() ? 'This PC is offline.' : 'No name server answers. Does this PC have a network?',
  };
}

/** What the bridge's rules say about an address. Null for public ones and for names. */
function ruleFor(host: string): BlockedAddress | null {
  if (host === HOST_ADDRESS) return { address: host, what: 'this PC', option: '--allow 127.0.0.1' };
  const blocked = parseAddress(host) && PUBLIC_ONLY.check(host);
  return blocked && { address: host, what: blocked.what, option: blocked.canAllow ? `--allow ${host}` : null };
}

/** A flow that opens later. Packets wait until then, but not many: UDP may lose some. */
function laterFlow(opening: Promise<DatagramFlow>, onError: (error: Error) => void): DatagramFlow {
  let waiting: Uint8Array[] = [];
  let opened: DatagramFlow | null = null;
  let isClosed = false;
  const flow: DatagramFlow = {
    onData: null,
    send: (data) => {
      if (opened) opened.send(data);
      else if (waiting.length < 16) waiting.push(data);
    },
    close: () => {
      isClosed = true;
      opened?.close();
    },
  };
  opening.then((real) => {
    if (isClosed) return real.close();
    opened = real;
    real.onData = (data) => flow.onData?.(data);
    for (const data of waiting) real.send(data);
    waiting = [];
  }, (error) => isClosed || onError(error));
  return flow;
}
