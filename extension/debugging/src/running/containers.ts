// The containers of the project, and where its files are in each one.

import { posix } from 'node:path';
import type { ContainerSummary, DockerClient, MountPoint } from '@cauldron/api-client';

export interface Container {
  id: string;
  /** `shop-api-1`. */
  name: string;
  /** The name of its service, such as `api`. Nothing for the container of this window. */
  service?: string;
  isRunning: boolean;
  /** What it has mounted of the project. Its image can have a copy of the rest. Empty for the container of this window: its files are where the editor has them. */
  roots: Root[];
  /** The ports that the PC sees, and which ones they are in the container. */
  published: { port: number; to: number }[];
}

/** The same folder, in the container of this window and in another one. */
export interface Root {
  local: string;
  remote: string;
}

const PROJECT = 'cauldron.project';
const SERVICE = 'com.docker.compose.service';
const FOLDER = 'com.docker.compose.project.working_dir';

/** The containers of the project that run, the one of this window first. With `stopped`, also the others. */
export async function containersOf(own: string, docker: DockerClient, { stopped = false } = {}): Promise<Container[]> {
  const all = await docker.containers.list({ all: stopped });
  const here = all.find(({ Id }) => Id === own);
  const describe = ({ Id, Names, Labels, Mounts, Ports, State }: ContainerSummary): Container => ({
    id: Id,
    name: nameOf(Id, Names),
    ...(Id !== own && { service: Labels?.[SERVICE] ?? nameOf(Id, Names) }),
    isRunning: State === 'running',
    roots: Id === own ? [] : rootsBetween(here?.Mounts ?? [], Mounts),
    published: (Ports ?? []).flatMap(({ PublicPort, PrivatePort, Type }) => (PublicPort && Type === 'tcp' ? [{ port: PublicPort, to: PrivatePort }] : [])),
  });
  if (!here) return [{ id: own, name: own, isRunning: true, roots: [], published: [] }];
  return [here, ...all.filter((one) => one !== here && isTogether(here, one))].map(describe);
}

const nameOf = (id: string, names: string[] | null) => names?.[0]?.slice(1) ?? id.slice(0, 12);

/** Both are of one project, or somebody has started a Compose file from a folder that this window has. */
function isTogether(here: ContainerSummary, other: ContainerSummary): boolean {
  const project = here.Labels?.[PROJECT] ?? here.Labels?.['cauldron.environment'];
  if (project && other.Labels?.[PROJECT] === project) return true;
  const folder = other.Labels?.[FOLDER];
  return folder !== undefined && here.Mounts.some(({ Source }) => Source.startsWith('/') && within(folder, Source) !== undefined);
}

/** Two containers have the same files where one has mounted a folder of the other one's mount, or all of it. */
export function rootsBetween(own: Pick<MountPoint, 'Source' | 'Destination'>[], other: Pick<MountPoint, 'Source' | 'Destination'>[]): Root[] {
  const withPath = (mounts: typeof own) => mounts.filter(({ Source }) => Source.startsWith('/'));
  return withPath(other).flatMap((there) => withPath(own).flatMap((here): Root[] => {
    const below = within(there.Source, here.Source);
    if (below !== undefined) return [{ local: posix.join(here.Destination, below), remote: there.Destination }];
    const above = within(here.Source, there.Source);
    return above === undefined ? [] : [{ local: here.Destination, remote: posix.join(there.Destination, above) }];
  }));
}

/** Where a file of the other container is in this one. */
export function localOf(path: string, roots: Root[]): string | undefined {
  const root = closest(roots, ({ remote }) => remote, path);
  return root && posix.join(root.local, within(path, root.remote)!);
}

/** The root that has this file of the editor. */
export const rootOf = (path: string, roots: Root[]): Root | undefined => closest(roots, ({ local }) => local, path);

/** A mount can be inside another one, and hides what is there. */
function closest(roots: Root[], folderOf: (root: Root) => string, path: string): Root | undefined {
  return roots.filter((root) => within(path, folderOf(root)) !== undefined).sort((a, b) => folderOf(b).length - folderOf(a).length)[0];
}

/** The rest of the path, from the folder on. Nothing if it is not in there. */
function within(path: string, folder: string): string | undefined {
  const rest = posix.relative(folder, path);
  return rest === '..' || rest.startsWith('../') ? undefined : rest;
}
