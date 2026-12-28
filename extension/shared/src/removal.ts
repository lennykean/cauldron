// What would be lost with a container or a project, and removing it. Its data stays, unless somebody says otherwise. The
// page and the editor both ask with this, so that they promise the same.

import { ApiError, type CauldronClient, type ContainerSummary, type DockerClient, type FileEntry, type Volume } from '@cauldron/api-client';
import { nameOf } from './format.ts';

export interface Clients {
  docker: DockerClient;
  cauldron: CauldronClient;
}

/** What was written into a folder after a moment. */
export interface Changed {
  /** From that folder. */
  paths: string[];
  /** There are more than these. */
  hasMore: boolean;
}

/** Nobody reads a longer list, and a database can have thousands of files. */
export const MOST = 200;
/** How many folders to look into. */
const FOLDERS = 2000;

/** Files keep their time when they come from this PC or from an image. So whatever is newer was written here. */
export async function changedSince(created: number, top: string, list: (folder: string) => Promise<FileEntry[]>): Promise<Changed> {
  const base = top === '/' ? '' : top;
  const paths: string[] = [];
  const folders = [''];
  let count = 0;
  for (let folder = folders.shift(); folder !== undefined; folder = folders.shift()) {
    if (paths.length >= MOST || ++count > FOLDERS) return { paths, hasMore: true };
    for (const { name, type, modified } of await list(`${base}${folder}` || '/')) {
      if (type === 'directory') folders.push(`${folder}/${name}`);
      else if (modified > created) paths.push(`${folder}/${name}`.slice(1));
    }
  }
  return { paths, hasMore: false };
}

/** The volumes that only these containers have. What somebody else uses too is not their data. */
export interface Data {
  /** With the name that people know: in a Compose file, or the one that they have given. */
  named: { volume: string; name: string }[];
  /** Older contents alone do not prompt for removal. Name them too if another volume prompts. */
  unnamed: { volume: string; words?: string; also?: string }[];
}

/** Since when a volume is there, or 0 if nobody knows: one that was repaired has an age of its own. */
export const ageOf = ({ CreatedAt, Labels }: Volume): number => (Labels?.['cauldron.rescued'] === undefined && Date.parse(CreatedAt ?? '')) || 0;

/** `belongs` finds volumes that no container has right now. */
export async function dataOf({ docker, cauldron }: Clients, containers: readonly ContainerSummary[], belongs: (volume: Volume) => boolean = () => false): Promise<Data> {
  const [volumes, all] = await Promise.all([docker.volumes.list(), docker.containers.list({ all: true })]);
  const ids = new Set(containers.map(({ Id }) => Id));
  const namesIn = (some: readonly ContainerSummary[]) => new Set(some.flatMap(({ Mounts }) => Mounts.flatMap(({ Type, Name }) => (Type === 'volume' && Name ? Name : []))));
  const own = namesIn(containers);
  const others = namesIn(all.filter(({ Id }) => !ids.has(Id)));
  const theirs = volumes.filter((volume) => (own.has(volume.Name) || belongs(volume)) && !others.has(volume.Name));
  const isUnnamed = ({ Labels }: Volume) => Labels?.['com.docker.volume.anonymous'] !== undefined;

  const unnamed: Data['unnamed'] = [];
  for (const volume of theirs.filter(isUnnamed)) {
    const isHere = ({ Name }: { Name?: string }) => Name === volume.Name;
    const container = containers.find(({ Mounts }) => Mounts.some(isHere));
    // From a container that is gone. Space has it in its list.
    if (!container) continue;
    const owner = container.Labels['com.docker.compose.service'] ?? nameOf(container);
    // Not since the container is there: Compose gives the volume to the next one.
    let hasEntries = false;
    const isWritten = await changedSince(ageOf(volume), '/', async (folder) => {
      const entries = await cauldron.files.list({ volume: volume.Name }, folder);
      if (entries.length) hasEntries = true;
      return entries;
    }).then(({ paths, hasMore }) => paths.length > 0 || hasMore, () => true);
    const path = container.Mounts.find(isHere)!.Destination;
    if (isWritten) unnamed.push({ volume: volume.Name, words: `what “${owner}” has in ${path}` });
    else if (hasEntries) unnamed.push({ volume: volume.Name, also: `what “${nameOf(container)}” has in ${path}` });
    else unnamed.push({ volume: volume.Name });
  }
  const named = theirs.filter((volume) => !isUnnamed(volume)).map(({ Name, Labels }) => ({ volume: Name, name: Labels?.['com.docker.compose.volume'] ?? Name }));
  return { named, unnamed };
}

/** `the volumes “a” and “b”`, `what “db” has in /var/lib/data`. Empty if there is nothing that anybody would miss. */
export function wordsForData({ named, unnamed }: Data): string[] {
  const names = named.map(({ name }) => `“${name}”`).join(', ').replace(/, ([^,]*)$/, ' and $1');
  return [...(named.length > 0 ? [`the ${named.length > 1 ? 'volumes' : 'volume'} ${names}`] : []), ...unnamed.flatMap(({ words }) => words ?? [])];
}

/** Part of the same choice, including when a person has selected several containers. */
export function alsoRemoved({ unnamed }: Data, action?: string): string {
  const choice = action ? `“${action}”` : 'This';
  return unnamed.map(({ also }) => also ? ` ${choice} also removes ${also}.` : '').join('');
}

/** A restored file can keep its old date. Never infer that a volume is empty from that date. */
export async function removeData({ docker, cauldron }: Clients, { named, unnamed }: Data, withData: boolean): Promise<void> {
  const ignore = (expected: number[]) => (error: unknown) => {
    if (!(error instanceof ApiError && expected.includes(error.status))) throw error;
  };
  if (withData) for (const { volume } of named) await docker.volumes.remove(volume).catch(ignore([404]));
  for (const { volume, words, also } of unnamed) {
    if (withData && (words || also)) await docker.volumes.remove(volume).catch(ignore([404]));
    else await cauldron.removeVolume(volume, { ifEmpty: true }).catch(() => {});
  }
}

/** Removes a container that belongs to no project, also while it runs. */
export async function removeContainer(clients: Clients, { Id }: ContainerSummary, data: Data, withData: boolean): Promise<void> {
  await clients.docker.containers.remove(Id, { force: true });
  await removeData(clients, data, withData);
}
