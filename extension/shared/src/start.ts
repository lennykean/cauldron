import { isUnsupported, type CauldronClient, type ContainerSummary, type DockerClient, type ProjectCheck, type ServiceOutline } from '@cauldron/api-client';

const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';

interface Clients {
  docker: DockerClient;
  cauldron: CauldronClient;
}

/**
 * Starts a container. If it is a service of a project, whatever it depends on starts before it: a front
 * end without its database looks as if the data were gone.
 */
export async function startContainer({ docker, cauldron }: Clients, { Id, Labels }: Pick<ContainerSummary, 'Id' | 'Labels'>): Promise<void> {
  const { [PROJECT]: name, [SERVICE]: service } = Labels ?? {};
  // Without its project it can only start alone, for example if a one-off container has these labels.
  if (!name || !service || Labels['com.docker.compose.oneoff'] === 'True') return docker.containers.start(Id);
  const events = await cauldron.projects.start({ name }, { services: [service] }).catch((error) => {
    // Another Docker knows no projects.
    if (!isUnsupported(error)) throw error;
  });
  if (!events) return docker.containers.start(Id);
  for await (const event of events) {
    if (event.type === 'end' && event.code) throw new Error(event.error ?? `ended with ${event.code}`);
  }
}

/** Ports of databases and such. They have no page to show. */
const WITHOUT_PAGE = new Set([22, 25, 53, 1433, 1521, 3306, 5432, 5672, 6379, 9092, 11211, 27017]);

/** Where the servers of front ends listen, unless somebody has chosen another port. */
const FRONT_ENDS = new Set([80, 3000, 4200, 4321, 5173]);

/**
 * The port on this PC with the page that people want to see. An API has a port as well, but only says
 * "Not Found" there. Nothing else in the project needs the front end, and it needs the API.
 */
export function pageOf(services: ProjectCheck['services']): number | undefined {
  const runs = services.filter(({ enabled, scale }) => enabled && scale > 0);
  const needed = new Set(runs.flatMap(({ dependsOn }) => dependsOn.map(({ service }) => service)));
  const pages = runs.flatMap((service) =>
    service.ports
      .filter(({ published, target, protocol }) => protocol === 'tcp' && Number(published) > 0 && !WITHOUT_PAGE.has(target))
      .map(({ published, target }) => ({ port: Number(published), points: pointsOf(service, target, needed) })),
  );
  // Equal ones stay in the order of the file.
  return pages.sort((a, b) => b.points - a.points)[0]?.port;
}

function pointsOf({ name, dependsOn }: ServiceOutline, target: number, needed: Set<string>): number {
  return (needed.has(name) ? 0 : 4) + (FRONT_ENDS.has(target) ? 2 : 0) + (dependsOn.length > 0 ? 1 : 0);
}
