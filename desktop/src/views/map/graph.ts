// What the view shows, from Docker's lists: containers, and the networks that connect them.

import type { ContainerSummary, Network } from '@cauldron/api-client';
import { imageOf, markOf, nameOf, type Mark } from '@cauldron/shared';
import { projectOf, serviceName, serviceOf } from '../../model/projects.ts';
import { statusOf, type Status } from '../../model/status.ts';

export interface MapContainer {
  id: string;
  name: string;
  /** Without the name of the project, which the networks around it already have. */
  label: string;
  image: string;
  /** Whether somebody works in it. */
  mark: Mark | undefined;
  project: string | undefined;
  status: Status;
  /** Of a container that has failed. */
  exitCode: number | undefined;
  networks: string[];
  /** The IDs of containers that it needs, as Compose has written it down. */
  needs: string[];
  /** The ports on the PC, and where they lead to. */
  ports: { outside: number; inside: number }[];
}

export interface MapNetwork {
  id: string;
  label: string;
  members: string[];
}

export interface MapGraph {
  containers: MapContainer[];
  networks: MapNetwork[];
}

/** Everything that runs, and what somebody has just seen here: a container that stops does not vanish from its project. */
export function visible(containers: ContainerSummary[], seen: ReadonlySet<string>): ContainerSummary[] {
  const projects = new Set(containers.filter(isAwake).map(projectOf));
  projects.delete(undefined);
  return containers.filter((container) => isAwake(container) || seen.has(container.Id) || projects.has(projectOf(container)));
}

export const isAwake = (container: ContainerSummary): boolean => !['created', 'exited', 'failed', 'removing'].includes(statusOf(container));

export function graphOf(containers: ContainerSummary[], networks: Network[]): MapGraph {
  const shown = containers.map((container) => describe(container, containers));
  const known = new Map(networks.map((network) => [network.Id, network]));
  const members = Map.groupBy(
    shown.flatMap((container) => container.networks.map((network) => ({ network, id: container.id }))),
    ({ network }) => network,
  );
  return {
    // The oldest come first, so that a new container does not move the others around.
    containers: shown.reverse(),
    networks: [...members].map(([id, list]) => ({ id, label: labelOf(known.get(id), id), members: list.map((member) => member.id) })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

function describe(container: ContainerSummary, all: ContainerSummary[]): MapContainer {
  const project = projectOf(container);
  // For example `db:service_healthy:false,cache:service_started:false`.
  const services = (container.Labels?.['com.docker.compose.depends_on'] ?? '').split(',').flatMap((entry) => entry.split(':')[0] || []);
  const ports = new Map((container.Ports ?? []).flatMap(({ PublicPort, PrivatePort, Type }) => (PublicPort && Type === 'tcp' ? [[PublicPort, PrivatePort] as const] : [])));
  return {
    id: container.Id,
    name: nameOf(container),
    label: serviceName(container),
    image: imageOf(container),
    mark: markOf(container),
    project,
    status: statusOf(container),
    exitCode: Number(/^Exited \((\d+)\)/.exec(container.Status)?.[1]) || undefined,
    networks: Object.entries(container.NetworkSettings?.Networks ?? {}).flatMap(([name, { NetworkID }]) => (name === 'none' || name === 'host' ? [] : [NetworkID || name])),
    needs: project ? all.filter((other) => projectOf(other) === project && services.includes(serviceOf(other) ?? '')).map(({ Id }) => Id) : [],
    ports: [...ports].map(([outside, inside]) => ({ outside, inside })).sort((a, b) => a.outside - b.outside),
  };
}

/** Compose names its networks `project_name`, and the first one is `project_default`. */
function labelOf(network: Network | undefined, id: string): string {
  if (!network) return id.slice(0, 12);
  const project = network.Labels?.['com.docker.compose.project'];
  const name = network.Labels?.['com.docker.compose.network'];
  return project && name ? (name === 'default' ? project : `${project} ${name}`) : network.Name;
}
