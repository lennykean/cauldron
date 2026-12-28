// Ports that lead into containers: in previews, and on this PC while cauldron-bridge is on.
//
// - Published ports, as with `docker run -p`.
// - All ports of containers that somebody works in, for as long as something listens there. So nobody has to say which
//   port a server for development has, and a login that comes back to http://localhost:PORT gets to the tool that waits.
// - Single ports that somebody has asked for, such as the one of a database that a program on the PC wants to open.

import { type Connection, type DatagramFlow, type Endpoint, type Gossamer, NetworkError } from './gossamer.ts';
import type { PublishedPort } from './types.ts';
import type { Listener, WayOut } from './way-out.ts';

/** A TCP port that leads into a container, as clients see it. */
export interface OpenPort {
  container: string;
  /** What the program listens on. */
  port: number;
  /** The number on this PC and of the preview. Without a wish, it is another one if somebody else has the same. */
  hostPort: number;
  /**
   * - `settings`: the container publishes it.
   * - `request`: somebody has asked for it, and can close it again.
   * - `program`: somebody works in the container, and a program listens there.
   */
  openedBy: 'settings' | 'request' | 'program';
  /** `inUse` means that another program on this PC has the port, and `off` that cauldron-bridge does not open it. */
  onThisPc: 'open' | 'inUse' | 'off';
}

/** Somebody wants this port to be open, whenever something listens there. */
export type RequestedPort = Pick<OpenPort, 'container' | 'port' | 'hostPort'>;

export interface PortProblem {
  container: string;
  port: number;
  protocol: 'tcp' | 'udp';
  why: 'inUse' | 'forbidden';
}

export interface OpenPortsOptions {
  /** `list` has changed. `isMoved` is false if that is only about this PC, so that previews still find what they had. */
  onChange?: (isMoved: boolean, problems: PortProblem[]) => void;
  /** A published TCP or UDP port did not open on this PC. */
  onNotOpen?: (problem: PortProblem) => void;
  /** Keeps UDP packets between two sides, until nobody has sent one for a while. */
  joinFlows: (name: string, inner: DatagramFlow, outer: DatagramFlow) => void;
}

export interface SavedPorts {
  published: { container: string; port: PublishedPort }[];
  followed: string[];
}

interface Open {
  readonly container: string;
  readonly port: PublishedPort;
  /** Otherwise it closes as soon as nothing listens there. */
  readonly isPublished: boolean;
  listener: Listener | null;
  opening?: Promise<Listener>;
  problem?: PortProblem;
}

/** A hostile program can listen on every port, and each one costs something in the page and on the PC. */
const MOST_FOLLOWED = 50;
const LAST_PORT = 65_535;
/** Tests often listen for a moment only, again and again, and nobody has to see that. In milliseconds. */
const DELAY = 50;

export class OpenPorts {
  readonly #gossamer: Gossamer;
  readonly #options: OpenPortsOptions;
  readonly #open = new Set<Open>();
  /** The containers that somebody works in. */
  readonly #followed = new Set<string>();
  /** By `CONTAINER PORT`. */
  readonly #requested = new Map<string, RequestedPort>();
  /**
   * What ports are called outside that are not published, by `CONTAINER PORT`. The number stays when the program stops,
   * because it may only start again, and a preview waits for it.
   */
  readonly #numbers = new Map<string, number>();
  /** By container: when to look again what listens. */
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #bridge: WayOut | null = null;
  #stopWatching?: () => void;

  constructor(gossamer: Gossamer, options: OpenPortsOptions) {
    this.#gossamer = gossamer;
    this.#options = options;
    gossamer.watchPorts((container) => this.#updateSoon(container));
  }

  /** Everything opens again on this PC, or closes there with null. */
  set bridge(bridge: WayOut | null) {
    this.#stopWatching?.();
    this.#bridge = bridge;
    this.#stopWatching = bridge?.watchLink?.(() => this.#linkChanged());
    this.#linkChanged();
  }

  /** Keep the preview numbers. Only the listeners belong to the old link. */
  #linkChanged(): void {
    let changed = false;
    for (const open of this.#open) {
      if (open.listener || open.problem) changed = true;
      this.#closeHere(open);
      this.#openHereLater(open);
    }
    if (changed) this.#changed(false);
  }

  // --- Published ports --------------------------------------------------------------------

  /**
   * Opens the published ports of a container that starts, as `docker run -p` does. Without the bridge, they only
   * exist as previews, and open on the PC as soon as it is turned on.
   *
   * They only open for programs on the PC itself, whatever address was asked for. If the PC does not give one, because
   * another program has it or because the system keeps it for administrators, it is still in previews. That is enough
   * for somebody who has chosen a number. For the others, this fails with EADDRINUSE and `port`.
   */
  async publish(container: string, ports: readonly PublishedPort[]): Promise<void> {
    if (!ports.length) return;
    const moved = this.#makeRoom(ports);
    const all = ports.map((port): Open => ({ container, port, isPublished: true, listener: null }));
    for (const open of all) this.#open.add(open);
    for (const other of moved) this.#update(other);
    this.#changed();
    // Network.start has already waited for the bridge.
    const bridge = this.#bridge;
    if (!bridge?.isUp) return all.forEach((open) => this.#openHereLater(open));
    const opening = all.map((open) => this.#openHere(open));
    const errors = (await Promise.allSettled(opening)).map((result) => (result.status === 'rejected' ? result.reason : null));
    if (this.#bridge !== bridge || !bridge.isUp) return;
    const failed = errors.findIndex((error, i) => error && !(ports[i]!.fixed && isKept(error)));
    if (failed < 0) return errors.forEach((error, i) => error && this.#didNotOpen(all[i]!, error));
    this.end(container);
    throw isKept(errors[failed]) ? portInUse(ports[failed]!) : errors[failed];
  }

  /** The others give their numbers to published ones. Returns the containers that need new ones now. */
  #makeRoom(ports: readonly PublishedPort[]): Set<string> {
    const moved = new Set<string>();
    for (const { protocol, hostPort } of ports) {
      if (protocol !== 'tcp') continue;
      this.#forgetNumber(hostPort);
      const open = this.#at('tcp', hostPort);
      if (!open || open.isPublished) continue;
      this.#remove(open);
      moved.add(open.container);
    }
    return moved;
  }

  // --- Other ports, while something listens there -------------------------------------------

  /** Until the container ends, whatever its programs listen on is open. */
  follow(container: string): void {
    this.#followed.add(container);
    this.#update(container);
  }

  /** From now on, this port is open whenever something listens there. Returns its number outside. */
  request(container: string, port: number): number {
    const published = [...this.#open].find((open) => open.isPublished && open.container === container && isTcp(open, port));
    if (published) return published.port.hostPort;
    const hostPort = this.#numberOf(container, port);
    this.#requested.set(keyOf(container, port), { container, port, hostPort });
    this.#update(container);
    return hostPort;
  }

  /** What somebody has requested in an earlier machine. The containers can come later. */
  requestAgain(ports: readonly RequestedPort[]): void {
    for (const port of ports) {
      this.#requested.set(keyOf(port.container, port.port), port);
      this.#update(port.container);
    }
  }

  takeBack(container: string, port: number): void {
    const key = keyOf(container, port);
    if (!this.#requested.delete(key)) return;
    if (!this.#followed.has(container)) this.#numbers.delete(key);
    this.#update(container);
    this.#changed();
  }

  /** Closes the ports of a container that has ended. Open connections go on until the container is gone. */
  end(container: string): void {
    this.#followed.delete(container);
    const open = [...this.#open].filter((open) => open.container === container);
    for (const one of open) this.#remove(one);
    const numbers = [...this.#numbers.keys()].filter((key) => isOf(key, container));
    for (const key of numbers) this.#numbers.delete(key);
    if (open.length || numbers.length) this.#changed();
  }

  /** The container is gone, and nobody can want anything of it any more. */
  forget(container: string): void {
    for (const key of this.#requested.keys()) if (isOf(key, container)) this.#requested.delete(key);
    this.end(container);
  }

  #updateSoon(container: string): void {
    const isWanted = this.#followed.has(container) || [...this.#requested.keys()].some((key) => isOf(key, container));
    if (!isWanted || this.#timers.has(container)) return;
    this.#timers.set(container, setTimeout(() => this.#update(container), DELAY));
  }

  /** Programs have begun or stopped to listen, or somebody wants something else. */
  #update(container: string): void {
    clearTimeout(this.#timers.get(container));
    this.#timers.delete(container);
    const wanted = this.#listening(container);
    let hasChanged = false;
    for (const open of [...this.#open]) {
      if (open.container !== container || open.port.protocol !== 'tcp') continue;
      if (wanted.delete(open.port.containerPort) || open.isPublished) continue;
      this.#remove(open);
      hasChanged = true;
    }
    for (const port of wanted) {
      const hostPort = this.#numberOf(container, port);
      const open: Open = {
        container,
        port: { protocol: 'tcp', hostAddress: '127.0.0.1', hostPort, containerPort: port },
        isPublished: false,
        listener: null,
      };
      this.#open.add(open);
      this.#openHereLater(open);
      hasChanged = true;
    }
    if (hasChanged) this.#changed();
  }

  /** The TCP ports that something listens on, as far as somebody wants them to be open. */
  #listening(container: string): Set<number> {
    const requested = new Set<number>();
    const others = new Set<number>();
    for (const { protocol, port } of this.#gossamer.listening(container)) {
      if (protocol !== 'tcp') continue;
      if (this.#requested.has(keyOf(container, port))) requested.add(port);
      else if (this.#followed.has(container)) others.add(port);
    }
    return new Set([...requested, ...[...others].slice(0, MOST_FOLLOWED)]);
  }

  /** The same number as in the container or the last time, or the next one that nobody has. */
  #numberOf(container: string, port: number): number {
    const key = keyOf(container, port);
    let number = this.#numbers.get(key);
    if (number !== undefined) return number;
    number = this.#requested.get(key)?.hostPort ?? port;
    while (number < LAST_PORT && this.#at('tcp', number)) number++;
    // It can belong to a program that has stopped. If that comes back, it gets another one.
    this.#forgetNumber(number);
    this.#numbers.set(key, number);
    return number;
  }

  #forgetNumber(number: number): void {
    for (const [key, taken] of this.#numbers) if (taken === number) this.#numbers.delete(key);
  }

  // --- Who uses them ----------------------------------------------------------------------

  /** For clients. */
  list(): OpenPort[] {
    const tcp = [...this.#open].filter(({ port }) => port.protocol === 'tcp');
    return tcp.map(({ container, port: { containerPort: port, hostPort }, isPublished, listener, problem }): OpenPort => ({
      container,
      port,
      hostPort,
      openedBy: isPublished ? 'settings' : this.#requested.has(keyOf(container, port)) ? 'request' : 'program',
      onThisPc: listener ? 'open' : problem?.why === 'inUse' ? 'inUse' : 'off',
    })).sort((a, b) => a.hostPort - b.hostPort);
  }

  /** The numbers that previews know, whether they are open on the PC or not, and whether something listens or not. */
  numbers(): number[] {
    return [...new Set([...this.list().map(({ hostPort }) => hostPort), ...this.#numbers.values()])].sort((a, b) => a - b);
  }

  /**
   * Connects a preview to one of them. Null if there is no such number. Many tools for developers only listen on
   * 127.0.0.1. Docker does not reach those, but here nobody else could see them anyway.
   */
  connect(hostPort: number): Promise<Connection> | null {
    const open = this.#at('tcp', hostPort);
    if (open) return this.#gossamer.connect(open.container, open.port.containerPort, { loopback: true, published: hostPort });
    for (const [key, number] of this.#numbers) {
      const [container = '', port] = key.split(' ');
      if (number === hostPort) return this.#gossamer.connect(container, Number(port), { loopback: true, published: hostPort });
    }
    return null;
  }

  /** Whose preview it is, also while nothing listens there. */
  ownerOf(hostPort: number): string | null {
    const open = this.#at('tcp', hostPort);
    if (open) return open.container;
    const [key] = [...this.#numbers].find(([, number]) => number === hostPort) ?? [];
    return key?.split(' ')[0] ?? null;
  }

  /**
   * Which container has this port of the PC, for other containers. They only get what somebody wanted to be open
   * (`isMeant`), and not what is open because somebody works there: that can be a debugger.
   */
  forContainers(protocol: PublishedPort['protocol'], hostPort: number): { container: string; port: number; loopback: boolean; isMeant: boolean } | null {
    const open = this.#at(protocol, hostPort);
    if (!open) return null;
    const { container, isPublished, port: { containerPort: port } } = open;
    return { container, port, loopback: !isPublished, isMeant: isPublished || this.#requested.has(keyOf(container, port)) };
  }

  // --- On this PC -------------------------------------------------------------------------

  /** Whoever had a port may have stopped. */
  tryAgain(): void {
    if (!this.#bridge?.isUp) return;
    for (const open of this.#open) if (open.problem?.why === 'inUse' && !open.opening) this.#openHereLater(open);
  }

  #openHereLater(open: Open): void {
    this.#openHere(open).catch((error) => this.#didNotOpen(open, error));
  }

  async #openHere(open: Open): Promise<void> {
    const bridge = this.#bridge;
    if (!bridge || (bridge.watchLink && !bridge.isUp)) return;
    const { protocol, hostPort } = open.port;
    const at = { address: '127.0.0.1', port: hostPort };
    const opening = protocol === 'tcp'
      ? bridge.listen(at, (outer) => this.#join(open, outer))
      : bridge.listenDatagrams(at, (outer, from) => this.#joinFlows(open, outer, from));
    open.opening = opening;
    try {
      const listener = await opening;
      if (open.opening !== opening) return listener.close();
      open.listener = listener;
      open.problem = undefined;
      this.#changed(false);
    } catch (error) {
      if (open.opening === opening) throw error;
    } finally {
      if (open.opening === opening) open.opening = undefined;
    }
  }

  #didNotOpen(open: Open, error: Error): void {
    if (!isKept(error) || !this.#open.has(open) || open.problem) return;
    const { container, port: { hostPort: port, protocol } } = open;
    open.problem = { container, port, protocol, why: isInUse(error) ? 'inUse' : 'forbidden' };
    this.#changed(false);
    if (open.isPublished) this.#options.onNotOpen?.(open.problem);
  }

  #join({ container, isPublished, port: { containerPort, hostPort } }: Open, outer: Connection): void {
    // As in Docker, a published port does not reach a server that only listens on 127.0.0.1.
    this.#gossamer.connect(container, containerPort, { published: hostPort, loopback: !isPublished, through: 'cauldron-bridge' })
      .then((inner) => join(inner, outer), () => outer.reset());
  }

  #joinFlows({ container, port: { containerPort, hostPort } }: Open, outer: DatagramFlow, from: Endpoint): void {
    this.#options.joinFlows(`published ${hostPort} ${from.address} ${from.port}`, this.#gossamer.datagrams(container, containerPort, { published: hostPort, through: 'cauldron-bridge' }), outer);
  }

  #closeHere(open: Open): void {
    open.opening = undefined;
    open.listener?.close();
    open.listener = null;
    open.problem = undefined;
  }

  // ----------------------------------------------------------------------------------------

  #at(protocol: PublishedPort['protocol'], hostPort: number): Open | undefined {
    return [...this.#open].find(({ port }) => port.protocol === protocol && port.hostPort === hostPort);
  }

  #remove(open: Open): void {
    this.#open.delete(open);
    this.#closeHere(open);
  }

  #changed(isMoved = true): void {
    this.#options.onChange?.(isMoved, [...this.#open].flatMap(({ isPublished, problem }) => isPublished && problem ? [problem] : []));
  }

  // --- Moments of the machine -------------------------------------------------------------

  /** Without what somebody has requested. That is a wish for the present, and also counts at an earlier moment. */
  save(): SavedPorts {
    const published = [...this.#open].filter(({ isPublished }) => isPublished);
    return { published: published.map(({ container, port }) => ({ container, port })), followed: [...this.#followed] };
  }

  restore({ published, followed }: SavedPorts): void {
    const before = [...this.#open];
    this.#open.clear();
    for (const { container, port } of published) {
      // A port that is open already stays open.
      const place = before.findIndex((open) => open.isPublished && open.container === container && isEqual(open.port, port));
      const open = place < 0 ? { container, port, isPublished: true, listener: null } : before.splice(place, 1)[0]!;
      this.#open.add(open);
      if (place < 0) this.#openHereLater(open);
    }
    for (const open of before) this.#closeHere(open);
    this.#numbers.clear();
    this.#followed.clear();
    for (const container of followed) this.#followed.add(container);
    const others = [...this.#requested.values()].map(({ container }) => container);
    for (const container of new Set([...followed, ...others])) this.#update(container);
    this.#changed();
  }

  close(): void {
    this.#stopWatching?.();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const open of this.#open) this.#closeHere(open);
    this.#open.clear();
    this.#followed.clear();
    this.#requested.clear();
    this.#numbers.clear();
  }
}

const keyOf = (container: string, port: number): string => `${container} ${port}`;
const isOf = (key: string, container: string): boolean => key.startsWith(`${container} `);
const isTcp = ({ port: { protocol, containerPort } }: Open, port: number): boolean => protocol === 'tcp' && containerPort === port;

const isEqual = (one: PublishedPort, other: PublishedPort): boolean =>
  one.protocol === other.protocol && one.hostPort === other.hostPort && one.containerPort === other.containerPort;

const isInUse = (error: unknown): boolean => error instanceof NetworkError && error.code === 'EADDRINUSE';
/** Another program has the port, or the system gives it to nobody. */
const isKept = (error: unknown): boolean => isInUse(error) || (error instanceof NetworkError && error.code === 'EACCES');

/** The engine knows it by its `kind`, and tries another port. */
function portInUse({ hostPort, protocol }: PublishedPort): Error {
  const message = `failed to bind host port 127.0.0.1:${hostPort}/${protocol}: address already in use`;
  return Object.assign(new NetworkError('EADDRINUSE', message), { kind: 'portInUse', port: hostPort });
}

/** Joins two connections. If one breaks, the other one does too. */
export function join(one: Connection, other: Connection): void {
  // `pipeTo` passes on the end, and an error in one of the two breaks the other one.
  one.readable.pipeTo(other.writable).catch(() => {});
  other.readable.pipeTo(one.writable).catch(() => {});
}
