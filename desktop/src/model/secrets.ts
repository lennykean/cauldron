// Logins and Secrets: the same table as Access, seen from the other side. One line for each login, variable and file of
// the person, with the projects that may use it. The engine sends no secret, and this leaves out the value of a setting.

import type { ContainerSummary, FileEntry, Login, LoginPermission, LoginProtection, LoginProject, Logins, LoginUse } from '@cauldron/api-client';
import { nameIn, readersOf } from '../../../extension/container-tools/src/readers.ts';
import { afterOf, byWhom, coversOf } from './access.ts';
import { computer } from './computer.ts';
import { bytes } from './format.ts';

export const HOME = '/root';

/** What a project may do with it. */
export interface SecretPermission {
  /** Of the login that somebody has allowed. For a folder, that can be a file in it. */
  login: string;
  project: LoginProject;
  /** It is no project, but a container that somebody has started with `-e NAME`. */
  isContainer: boolean;
  at: string | null;
  covers: string;
  used: LoginUse | null;
  /** What somebody has to know after they have taken it back. */
  after?: string;
}

export interface SecretRow {
  id: string;
  /** Missing for a file that nobody has allowed for a project yet. */
  login?: string;
  name: string;
  about: string;
  /** A file or folder, and where it is. */
  path?: string;
  isFolder?: boolean;
  /** Somebody has moved or deleted it. */
  isMissing?: boolean;
  /** The public half of an SSH key. */
  key?: string;
  /** All projects have it, and nobody is asked. */
  isForAll: boolean;
  /** Whether there can be a new value without a new line. */
  canReplace: boolean;
  /** Where it comes from. */
  origin?: string;
  permissions: SecretPermission[];
  /** Containers that somebody has started with this file. */
  containers: { name: string; at: string }[];
  used?: { time: number; by: string };
}

export interface SecretSection {
  id: 'logins' | 'variables' | 'files';
  title: string;
  rows: SecretRow[];
}

/** The files in which programs keep their own login. They are those of core/crates/logins/src/programs.rs. */
export const PROGRAMS: Record<string, string> = {
  '/root/.claude/.credentials.json': 'Claude Code',
  '/root/.codex/auth.json': 'Codex',
  '/root/.local/share/opencode/auth.json': 'OpenCode',
};

const isLogin = ({ kind, name }: Login) => kind === 'git' || kind === 'registry' || kind === 'ssh' || (kind === 'file' && name in PROGRAMS);

export interface HomeFiles {
  /** What is in the home folder of Cauldron itself. */
  entries: readonly FileEntry[];
  /** The files and folders further down that somebody has allowed for a project, by their path. Null if one is gone. */
  others: ReadonlyMap<string, FileEntry | null>;
}

export function secretsOf({ logins, lock }: Pick<Logins, 'logins' | 'lock'>, files: HomeFiles, containers: readonly ContainerSummary[]): SecretSection[] {
  const sorted = (rows: SecretRow[]) => rows.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id));
  const kept = logins.filter(({ kind, name }) => kind === 'file' && !(name in PROGRAMS));
  const entries = new Map([...files.others, ...files.entries.map((entry): [string, FileEntry] => [`${HOME}/${entry.name}`, entry])]);
  const paths = new Set([...kept.map(({ name }) => name), ...files.entries.map(({ name }) => `${HOME}/${name}`)]);
  const ids = new Set(containers.map(({ Id }) => Id));
  const row = (login: Login) => loginRow(login, ids);
  return [
    { id: 'logins', title: 'Logins', rows: sorted(logins.filter(isLogin).map(row)) },
    { id: 'variables', title: 'Variables', rows: sorted(logins.filter(({ kind }) => kind === 'variable').map(row)) },
    { id: 'files', title: 'Files', rows: sorted([...paths].map((path) => fileRow(path, entries.get(path), { logins, lock }, containers))) },
  ];
}

function loginRow(login: Login, containers: ReadonlySet<string>): SecretRow {
  const { id, kind, site, name, key, isSecret, createdBy, permissions, used } = login;
  const program = kind === 'file' ? PROGRAMS[name] : undefined;
  return {
    id,
    login: id,
    name: program ?? (kind === 'ssh' || kind === 'variable' ? name : (site ?? name)),
    about: program ? `Program login, in ${nameIn(name)}` : aboutOf(login),
    ...(key && { key: key.text }),
    isForAll: !isSecret,
    canReplace: kind !== 'ssh' && !program,
    origin: `Added ${dayOf(login.created)}${createdBy ? `, ${byWhom(createdBy)} in ${createdBy.container}` : ''}`,
    permissions: permissions.map((permission) => permissionOf(login, permission, containers)),
    containers: [],
    ...(used && { used: usedOf(used) }),
  };
}

function aboutOf({ kind, name, repository, key, isSecret }: Login): string {
  switch (kind) {
    case 'git':
      return `Git, as ${name}${repository ? `, only for ${repository}` : ''}`;
    case 'registry':
      return `Images, as ${name}${repository ? `, only for ${repository}` : ''}`;
    case 'ssh':
      return `SSH key${key ? `, ${key.fingerprint}` : ''}`;
    default:
      return isSecret ? 'Secret' : 'Not secret';
  }
}

const isIn = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`);

function fileRow(path: string, entry: FileEntry | null | undefined, known: Pick<Logins, 'logins' | 'lock'>, containers: readonly ContainerSummary[]): SecretRow {
  const own = known.logins.find(({ kind, name }) => kind === 'file' && name === path);
  // Whoever has a file in this folder is of interest here, and whoever has the folder around it as well.
  const fitting = known.logins.filter(({ kind, name }) => kind === 'file' && (isIn(name, path) || isIn(path, name)));
  const used = fitting.flatMap(({ used }) => used ?? []).sort((a, b) => b.time - a.time)[0];
  const readers = readersOf(path, known, containers);
  const isFolder = entry?.type === 'directory';
  return {
    id: own?.id ?? path,
    ...(own && { login: own.id }),
    name: nameIn(path),
    path,
    isFolder,
    isMissing: !entry,
    about: !entry ? 'Missing' : isFolder ? 'Folder' : bytes(entry.size),
    isForAll: readers.isForAll,
    canReplace: !!entry,
    ...(entry && { origin: `${own ? `Added ${dayOf(own.created)}, changed` : 'Changed'} ${dayOf(entry.modified)}` }),
    permissions: fitting.flatMap((login) =>
      login.permissions.map((one) => {
        const permission = permissionOf(login, one, new Set());
        return login.name === path ? permission : { ...permission, covers: `${permission.covers}: ${nameIn(login.name)}` };
      }),
    ),
    containers: readers.containers,
    ...(used && { used: usedOf(used) }),
  };
}

const permissionOf = (login: Login, permission: LoginPermission, containers: ReadonlySet<string>): SecretPermission => {
  const { project, at, gives, used } = permission;
  return { login: login.id, project, isContainer: containers.has(project.id), at, covers: coversOf(login, permission), used, ...(gives && { after: afterOf(login, project) }) };
};

const usedOf = ({ time, asker }: LoginUse) => ({ time, by: `${byWhom(asker)}${asker.project && asker.command ? ` in ${asker.project.name}` : ''}` });

/** `today at 14:02`, `on December 3`, and with the year if it is another one. */
function dayOf(time: number): string {
  const [date, today] = [new Date(time), new Date()];
  if (date.toDateString() === today.toDateString()) return `today at ${date.toLocaleString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
  return `on ${date.toLocaleString('en-US', { month: 'long', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }) })}`;
}

/** `shop and blog` in the line. */
export function whoOf({ isForAll, permissions, containers }: SecretRow): string {
  if (isForAll) return 'All environments';
  const names = [...new Set([...permissions.map(({ project }) => project.name), ...containers.map(({ name }) => name)])];
  return names.length === 0 ? 'None' : names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} others`;
}

/** Who could open it. With only the profile, the files are not encrypted. */
export function protectionOf(protection: LoginProtection | null): { text: string; action: string } {
  switch (protection?.kind) {
    case 'browser':
      return { text: `Encrypted, opens only on this ${computer}`, action: 'Change…' };
    case 'passkey':
      return { text: 'Encrypted with your passkey', action: 'Change…' };
    case 'password':
      return { text: 'Encrypted with your password', action: 'Change…' };
    default:
      return { text: 'Anyone with a copy of this browser profile can read them.', action: 'Protect…' };
  }
}
