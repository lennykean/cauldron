// How containers belong together, as Docker Compose writes it into their labels.

import type { ContainerSummary } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';

export const projectOf = ({ Labels }: ContainerSummary): string | undefined => Labels?.['com.docker.compose.project'];
/** The project in whose terminals somebody has started it. The engine writes this, so nobody can pretend it. */
const ownerOf = ({ Labels }: ContainerSummary): string | undefined => Labels?.['cauldron.project'];
/** Whether it belongs to a project, also if Compose has another name for it. */
export const isIn = (container: ContainerSummary, project: string | undefined): boolean => !!project && [projectOf(container), ownerOf(container)].includes(project);
export const serviceOf = ({ Labels }: ContainerSummary): string | undefined => Labels?.['com.docker.compose.service'];
/** A service with a `scale` has several containers. */
export const numberOf = ({ Labels }: ContainerSummary): string => Labels?.['com.docker.compose.container-number'] ?? '1';

/** The name without the project in front, for places that show the project. */
export function serviceName(container: ContainerSummary): string {
  const [name, project] = [nameOf(container), projectOf(container)];
  if (!project || !name.startsWith(`${project}-`)) return name;
  const rest = name.slice(project.length + 1);
  // Most services have one container. The 1 at the end says nothing then.
  return rest === `${serviceOf(container)}-1` ? serviceOf(container)! : rest;
}

/** Projects by name, and the containers without one at the end. */
export function groupByProject(containers: ContainerSummary[]): { project: string | undefined; members: ContainerSummary[] }[] {
  const groups = Map.groupBy(containers, projectOf);
  return [...groups]
    .map(([project, members]) => ({ project, members: project ? members.toSorted((a, b) => serviceName(a).localeCompare(serviceName(b), 'en', { numeric: true })) : members }))
    .sort((a, b) => (a.project === undefined ? 1 : b.project === undefined ? -1 : a.project.localeCompare(b.project)));
}
