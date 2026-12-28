// What containers publish.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { DEBUGGER_PORTS } from '@cauldron/shared';
import type { Outside } from './bridge.ts';

export interface PublishedPort {
  /** On the PC. */
  port: number;
  /** In the container. */
  inside: number;
  protocol: 'tcp' | 'udp';
  container: ContainerSummary;
}

/** Sorted by their numbers. Docker names each port twice, once for IPv6. */
export function publishedPorts(containers: readonly ContainerSummary[]): PublishedPort[] {
  const ports = containers.flatMap((container) =>
    (container.Ports ?? []).flatMap(({ IP = '', PublicPort, PrivatePort, Type }) => (PublicPort && !IP.includes(':') ? [{ port: PublicPort, inside: PrivatePort, protocol: Type as 'tcp' | 'udp', container }] : [])),
  );
  return ports.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

/** Docker also has no ports for the others in its list. */
const RUNS = new Set(['running', 'paused']);

/** Ephemeral (32768+) and debugger ports opened by programs belong to agents, debuggers, tests, and logins, not dev servers. */
const isUserPort = ({ openedBy, hostPort, port }: { openedBy: string; hostPort: number; port: number }): boolean =>
  openedBy !== 'program' || (hostPort < 32768 && !DEBUGGER_PORTS.has(port));

/**
 * What a preview can show: also what programs listen on in containers that somebody works in, such as a server for
 * development. The network can know a port a moment before the list says that its container has started. It does not
 * count before that, or a preview would show the page and then load it again because of the start.
 */
export function openPorts(containers: readonly ContainerSummary[], outside: Outside): PublishedPort[] {
  const published = publishedPorts(containers).filter(({ protocol }) => protocol === 'tcp');
  const taken = new Set(published.map(({ port }) => port));
  const others = (outside?.ports ?? []).flatMap(({ container: id, hostPort, port }) => {
    const container = containers.find(({ Id }) => Id === id);
    return container && RUNS.has(container.State) && !taken.has(hostPort) ? [{ port: hostPort, inside: port, protocol: 'tcp' as const, container }] : [];
  });
  return [...published, ...others].sort((a, b) => a.port - b.port);
}

/**
 * What the Containers list and Container view show in their Ports column/header: all published ports (TCP and UDP)
 * plus non-ephemeral TCP ports that programs in running containers are actively listening on (e.g. a Vite dev server).
 */
export function shownPorts(containers: readonly ContainerSummary[], outside: Outside): PublishedPort[] {
  const published = publishedPorts(containers);
  const taken = new Set(published.filter(({ protocol }) => protocol === 'tcp').map(({ port }) => port));
  const others = (outside?.ports ?? []).flatMap((open) => {
    if (!isUserPort(open) || taken.has(open.hostPort)) return [];
    const container = containers.find(({ Id }) => Id === open.container);
    return container && RUNS.has(container.State) ? [{ port: open.hostPort, inside: open.port, protocol: 'tcp' as const, container }] : [];
  });
  return [...published, ...others].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

/** What it will publish as soon as it runs. */
export function futurePorts(container: ContainerSummary, details: ContainerDetails | undefined): PublishedPort[] {
  const ports = Object.entries(details?.HostConfig.PortBindings ?? {}).flatMap(([target, bindings]) => {
    const [inside, protocol] = target.split('/');
    const own = (bindings ?? []).filter(({ HostPort }) => Number(HostPort) > 0);
    return own.map(({ HostPort }) => ({ port: Number(HostPort), inside: Number(inside), protocol: protocol as 'tcp' | 'udp', container }));
  });
  return ports.sort((a, b) => a.port - b.port);
}

export interface Listening extends PublishedPort {
  /** Its container listens on others, and not on this one. */
  isQuiet: boolean;
}

/** `listening` has `ID/PORT`, inside of the container. The kernel only says it for TCP. */
export function byListening(ports: readonly PublishedPort[], listening: ReadonlySet<string>): Listening[] {
  const answering = new Set([...listening].map((key) => key.split('/')[0]));
  const marked = ports.map((port) => ({ ...port, isQuiet: port.protocol === 'tcp' && answering.has(port.container.Id) && !listening.has(`${port.container.Id}/${port.inside}`) }));
  return [...marked.filter(({ isQuiet }) => !isQuiet), ...marked.filter(({ isQuiet }) => isQuiet)];
}

/** In the words of `-p`. */
export const portWords = ({ port, inside, protocol }: PublishedPort): string => `${port}:${inside}${protocol === 'tcp' ? '' : `/${protocol}`}`;

/** Databases, queues and the like, by the ports that they have in their containers. */
const OTHERS = new Set([21, 22, 25, 53, 110, 143, 389, 465, 587, 636, 993, 995, 1433, 1521, 1883, 2181, 2379, 3306, 4222, 5432, 5672, 6379, 6432, 6650, 7687, 8883, 9042, 9092, 11211, 26257, 27017, 28015, 33060, 50051]);

/** Whether a browser is likely to show something there. */
export const isWebsite = ({ inside, protocol }: PublishedPort): boolean => protocol === 'tcp' && !OTHERS.has(inside);
