// How the containers of a network reach each other.

import type { ContainerDetails, ContainerSummary, Machine, Network } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';

export interface Member {
  container: ContainerSummary;
  /** Empty while it does not run. */
  address: string;
  /** What the others call it. The shortest one comes first, which is the name of the service in a project. */
  names: string[];
  /** Ports that something waits on, as far as anybody knows. */
  ports: number[];
}

/** Docker's own networks. Nobody can remove them, and there are no names in them. */
export const isBuiltIn = ({ Name }: Pick<Network, 'Name'>): boolean => ['bridge', 'host', 'none'].includes(Name);

export function membersOf(network: Network, containers: ContainerSummary[], details: ReadonlyMap<string, ContainerDetails>, listening: ReadonlyMap<string, number[]>): Member[] {
  return containers.flatMap((container) => {
    const known = details.get(container.Id);
    // The list knows first that a container has left, and the details know the names.
    const endpoint = container.NetworkSettings.Networks[network.Name];
    if (!endpoint) return [];
    const aliases = known?.NetworkSettings.Networks?.[network.Name]?.Aliases ?? [];
    const names = isBuiltIn(network) ? [] : [...new Set([nameOf(container), ...aliases])].filter((name) => !container.Id.startsWith(name));
    // What the image says is only a guess, but better than nothing.
    const declared = Object.keys(known?.Config.ExposedPorts ?? {}).map((port) => Number.parseInt(port));
    const ports = listening.get(container.Id) ?? declared;
    return [{ container, address: endpoint.IPAddress ?? '', names: names.sort((a, b) => a.length - b.length || a.localeCompare(b)), ports: [...new Set(ports)].sort((a, b) => a - b) }];
  });
}

/** The TCP ports where others can reach each container. What a program keeps to itself is not among them. */
export function listeningPorts({ processes }: Pick<Machine, 'processes'>): Map<string, number[]> {
  const ports = new Map<string, number[]>();
  for (const { container, listening } of processes) {
    for (const { protocol, address, port } of listening) {
      if (protocol !== 'tcp' || /^127\.|^::1$|^\[::1\]$/.test(address)) continue;
      ports.set(container, [...(ports.get(container) ?? []), port]);
    }
  }
  return ports;
}

/** On a network that is only there because somebody has connected two containers. */
export const CONNECTS = 'dev.cauldron.connects';
const COMPOSE = 'com.docker.compose.project';

const MANAGED = ['cauldron.environment', 'cauldron.project', 'cauldron.terminal'];

/** Cauldron looks after it: a part of a project, or a terminal of its own. Other labels of Cauldron are also on what somebody has just run. */
export const isManaged = ({ Labels }: Pick<ContainerSummary, 'Labels'>): boolean => MANAGED.some((label) => label in (Labels ?? {}));

/** A network with names that a container is in. */
export interface Joined {
  network: string;
  /** The project that it belongs to. */
  project: string | undefined;
  /** Who else is in it now. */
  others: ContainerSummary[];
  /** Somebody has made it with **Connect to…**. */
  isConnection: boolean;
}

const isIn = (container: ContainerSummary, network: string): boolean => network in (container.NetworkSettings?.Networks ?? {});

export const networksOf = (container: ContainerSummary, networks: readonly Network[], containers: readonly ContainerSummary[]): Joined[] =>
  networks
    .filter((network) => !isBuiltIn(network) && isIn(container, network.Name))
    .map(({ Name, Labels }) => ({
      network: Name,
      project: Labels?.[COMPOSE],
      others: containers.filter((other) => other.Id !== container.Id && isIn(other, Name)),
      isConnection: Labels?.[CONNECTS] !== undefined,
    }));

/** Not with `--network host` or `none`, and not if it uses the network of another container. */
const canJoin = (settings: ContainerSummary['NetworkSettings'] | undefined): boolean => Object.keys(settings?.Networks ?? {}).some((name) => name !== 'host' && name !== 'none');

/** Whom somebody can connect a container to: others that run without a project, and whole projects. */
export function partnersOf(container: ContainerSummary, networks: readonly Network[], containers: readonly ContainerSummary[], projects: readonly { name: string; compose: string }[]): { others: ContainerSummary[]; projects: { name: string; network: string }[] } {
  if (!canJoin(container.NetworkSettings)) return { others: [], projects: [] };
  const joined = new Set(networksOf(container, networks, containers).flatMap(({ others }) => others.map(({ Id }) => Id)));
  const isAlone = ({ Labels, NetworkSettings }: ContainerSummary) => !Labels?.[COMPOSE] && !isManaged({ Labels }) && canJoin(NetworkSettings);
  return {
    others: containers.filter((other) => other.Id !== container.Id && other.State === 'running' && isAlone(other) && !joined.has(other.Id)),
    projects: projects.flatMap(({ name, compose }) => {
      const network = networks.find(({ Name, Labels }) => Labels?.[COMPOSE] === compose && Name === `${compose}_default`)?.Name;
      return network && !isIn(container, network) ? [{ name, network }] : [];
    }),
  };
}

/** The network for two containers: one that one of them is in already, or a new one. `missing` are those that are not in it. */
export function connectionOf(one: ContainerSummary, other: ContainerSummary, networks: readonly Network[]): { network: string; isNew: boolean; missing: ContainerSummary[] } {
  const pair = [one, other];
  // That of a project is only for the project. Whoever wants that chooses the project.
  const own = networks.filter((network) => !isBuiltIn(network) && !network.Labels?.[COMPOSE]);
  const name = pair.map(nameOf).toSorted().join('-');
  const known = own.find(({ Name }) => pair.some((container) => isIn(container, Name))) ?? own.find(({ Name }) => Name === name);
  const network = known?.Name ?? name;
  return { network, isNew: !known, missing: pair.filter((container) => !isIn(container, network)) };
}
