// Who can read a file of Cauldron's own: the projects that somebody has allowed it for, and the containers that have it.

import type { ContainerSummary, Login, Logins } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { ENVIRONMENT } from '../place.ts';
import { isOwnTerminal } from '../terminals/own.ts';

export interface ReadingProject {
  id: string;
  name: string;
  /** The ID of what somebody has allowed, and its name: `~/.aws`. */
  login: string;
  what: string;
  since: number;
  used: number | null;
}

export interface Readers {
  /** As people write it: `~/.aws/config`. */
  name: string;
  /** Nobody can know it, as long as the logins are locked. */
  isKnown: boolean;
  /** Without a secret in it, it is a setting, and nobody is asked. */
  isForAll: boolean;
  projects: ReadingProject[];
  /** Those that somebody has started with it. `at` is where it is there. */
  containers: { name: string; at: string }[];
}

const HOME = '/root';
/** The engine's own label of everything that belongs to a project. */
const PROJECT = 'cauldron.project';

/** `~/.aws` for `/root/.aws`. */
export const nameIn = (path: string): string => (path === HOME ? '~' : path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path);

const isIn = (folder: string, path: string): boolean => path === folder || path.startsWith(folder === '/' ? folder : `${folder}/`);

/** For a folder, also those that can only read something in it. */
export function readersOf(path: string, { logins, lock }: Pick<Logins, 'logins' | 'lock'>, containers: readonly ContainerSummary[]): Readers {
  const files = logins.filter(({ kind }) => kind === 'file').map((login) => ({ login, path: pathOf(login) }));
  const fitting = files.filter((file) => isIn(file.path, path) || isIn(path, file.path));
  const projects = fitting.flatMap(({ login }) => login.permissions.map(({ project, since, used }) => ({ ...project, login: login.id, what: nameIn(login.name.replace(/\/$/, '')), since, used: used?.time ?? null })));
  const names = new Set(projects.map(({ name }) => name));
  return {
    name: nameIn(path),
    isKnown: lock !== 'closed',
    isForAll: files.some((file) => !file.login.isSecret && isIn(file.path, path)),
    projects,
    containers: containers.flatMap((container) => {
      const mount = container.Mounts?.find(({ Type, Source }) => Type === 'bind' && !!Source && (isIn(Source, path) || isIn(path, Source)));
      if (!mount || isOwnTerminal(container) || names.has(container.Labels[PROJECT] ?? container.Labels[ENVIRONMENT] ?? '')) return [];
      return [{ name: nameOf(container), at: mount.Destination }];
    }),
  };
}

const pathOf = ({ name }: Login): string => name.replace(/^~(?=\/|$)/, HOME).replace(/\/$/, '');

/** `a, b and c` */
export const listOf = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? ''));
const unique = (names: readonly string[]): string[] => [...new Set(names)];
/** A project can be called `pictures`, and in a sentence that would read like any other word. */
export const quoted = (name: string): string => `“${name}”`;

const dayOf = (time: number): string => {
  const date = new Date(time);
  return date.toDateString() === new Date().toDateString() ? 'today' : date.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
};

const lastUsed = (used: number | null): string => (used === null ? '' : ` · last used ${dayOf(used).replace(/^(?!today)/, 'on ')}`);

function isPrivate({ isKnown, isForAll, projects, containers }: Readers, ready: boolean): boolean {
  return ready && isKnown && !isForAll && !projects.length && !containers.length;
}

function accessLabel(readers: Readers, ready: boolean): string | undefined {
  if (!readers.isKnown) return 'Environment access unknown · Logins locked';
  if (!ready) return 'Access unknown';
  if (readers.isForAll) return 'All environments';
  if (isPrivate(readers, ready)) return 'Private';
}

/** One line, for above the file. */
export function lineAbout(readers: Readers, ready = true): string {
  const label = accessLabel(readers, ready);
  if (label) return label;
  const { projects, containers } = readers;
  const names = unique(projects.map(({ name }) => quoted(name)));
  const all = [...names, ...unique(containers.map(({ name }) => quoted(name)))];
  const usage = names.length === 1 && !containers.length ? lastUsed(projects[0]!.used) : '';
  return `Read access · ${listOf(all)}${usage}`;
}

export function accessBar(readers: Readers, uri: string, ready: boolean) {
  const text = lineAbout(readers, ready);
  if (isPrivate(readers, ready)) return { icon: 'lock', text, buttons: [] };
  const icon = ready && readers.isKnown ? 'eye' : 'warning';
  return { icon, text, buttons: [{ label: 'File Access…', command: 'cauldron.whoCanSee', args: [uri] }] };
}

/** All of them, one line for each. */
export function wordsAbout(readers: Readers, ready = true): string {
  const { name, projects, containers } = readers;
  const label = accessLabel(readers, ready);
  // Somebody can have allowed the folder around it, or only something in it.
  const ofProject = ({ name: project, what, used }: ReadingProject) => `Environment ${quoted(project)}${what === name ? '' : ` · ${what}`}${lastUsed(used)}`;
  return [
    ...(label ? [label] : []),
    ...projects.map(ofProject),
    ...containers.map(({ name: container, at }) => `Container ${quoted(container)} · mounted at ${at} until removed`),
  ].join('\n');
}

export const mountOption = (name: string): string => `-v ${name}:${name.replace(/^~/, HOME)}`;

/** For the tree: how many projects, and which. */
export function markFor({ isForAll, projects }: Readers): { badge?: string; tooltip: string } | undefined {
  if (isForAll) return { tooltip: 'All environments' };
  const names = unique(projects.map(({ name }) => name));
  return names.length > 0 ? { badge: String(Math.min(names.length, 99)), tooltip: `Read by ${listOf(names.map(quoted))}` } : undefined;
}
