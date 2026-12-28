// Where a language server runs: in the container that has the packages and tools of the code. In many projects this is
// not the dev container but a service, and then the files have other paths there.

import { posix } from 'node:path';
import type { ContainerTools, Environment } from '../../container-tools/api.ts';
import { containersOf, localOf, rootOf, type Container, type Root } from '../../debugging/src/running/containers.ts';
import { CHECKSUMS, findCopy } from '../../debugging/src/running/copies.ts';
import type { Language } from './languages.ts';
import { output } from '../../debugging/src/run.ts';

export interface Place {
  environment: Environment;
  /** `api`, or `shop-dev`. */
  name: string;
  isOwn: boolean;
  /** Where the project's files are in there, if that is not where the editor has them. */
  roots: Root[];
  /** Where the code begins, as the container names it. */
  folder: string;
  /** `Python 3.13.18` */
  version: string;
  /** Services that could have the packages, but do not run. */
  stopped: string[];
}

/** There is no container for this language. */
export interface Nowhere {
  tried: string[];
  stopped: string[];
}

/** Whether the editor sees a file with this path. */
type Exists = (path: string) => Promise<boolean>;

export const isPlace = (one: Place | Nowhere): one is Place => 'environment' in one;

export async function findPlace(path: string, language: Language, tools: ContainerTools, own: Environment, exists: Exists): Promise<Place | Nowhere> {
  const containers = await containersOf(own.container, tools.docker, { stopped: true });
  const services = containers.filter(({ service }) => service !== undefined);
  const stopped = services.filter(({ isRunning, roots }) => !isRunning && rootOf(path, roots)).map(({ service }) => service!);
  const top = await beginningOf(path, own.folder, language, exists);
  const here = async (): Promise<Place | undefined> => {
    const version = await versionIn(own, top, language);
    return version === undefined ? undefined : { environment: own, name: own.name, isOwn: true, roots: [], folder: top, version, stopped };
  };
  // Somebody has installed the packages here.
  if (language.packages && (await exists(posix.join(top, language.packages)))) {
    const place = await here();
    if (place) return place;
  }
  const running = services.filter(({ isRunning }) => isRunning);
  const mounted = running.filter(({ roots }) => rootOf(path, roots));
  for (const find of [...mounted.map((one) => () => inMount(path, one, language, tools, exists)), ...running.filter((one) => !mounted.includes(one)).map((one) => () => inCopy(path, one, language, tools, own, exists))]) {
    const place = await find().catch((error) => void console.warn('No language server can run in a container', error));
    if (place) return { ...place, stopped };
  }
  return (await here()) ?? { tried: [own.name, ...mounted.map(({ service }) => service!)], stopped };
}

type Found = Omit<Place, 'stopped'> | undefined;

async function inMount(path: string, container: Container, language: Language, tools: ContainerTools, exists: Exists): Promise<Found> {
  const environment = await tools.open(container.id);
  return at(environment, container, container.roots, rootOf(path, container.roots)!, path, language, exists);
}

/** An image can have a copy of the files, as `COPY . .` makes it. */
async function inCopy(path: string, container: Container, language: Language, tools: ContainerTools, own: Environment, exists: Exists): Promise<Found> {
  const environment = await tools.open(container.id);
  if ((await versionIn(environment, '/', language)) === undefined) return undefined;
  const sums = (one: Environment) => async (paths: string[]) => (await output(one, CHECKSUMS, paths)).split('\n').slice(0, paths.length).map((line) => line || undefined);
  const copy = await findCopy(path, own.folder, [environment.folder], sums(own), sums(environment), (file) => localOf(file, container.roots) === undefined);
  return copy && at(environment, container, [...container.roots, copy.root], copy.root, path, language, exists);
}

async function at(environment: Environment, { service }: Container, roots: Root[], root: Root, path: string, language: Language, exists: Exists): Promise<Found> {
  const top = await beginningOf(path, root.local, language, exists);
  const folder = posix.join(root.remote, posix.relative(root.local, top));
  const version = await versionIn(environment, folder, language);
  return version === undefined ? undefined : { environment, name: service!, isOwn: false, roots, folder, version };
}

/** The version of the language in this container, if it is there. */
async function versionIn(environment: Environment, folder: string, { look }: Language): Promise<string | undefined> {
  try {
    return (await output(environment, look, [], folder)).trim();
  } catch {
    return undefined;
  }
}

/** The closest folder above with one of the files that mark a beginning, but not above `top`. */
async function beginningOf(path: string, top: string, { marks }: Language, exists: Exists): Promise<string> {
  const folders: string[] = [];
  for (let folder = posix.dirname(path); folder === top || folder.startsWith(top === '/' ? '/' : `${top}/`); folder = posix.dirname(folder)) {
    folders.push(folder);
    if (folder === '/') break;
  }
  for (const names of marks) {
    for (const folder of folders) if ((await Promise.all(names.map((name) => exists(posix.join(folder, name))))).includes(true)) return folder;
  }
  return top;
}
