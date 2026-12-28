import { ApiError, type CauldronClient, type EnvironmentNeed, type Login, type LoginProject } from '@cauldron/api-client';
import { HOME, PROGRAMS } from '../../model/secrets.ts';

export type Kind = EnvironmentNeed['kind'];
export interface Item {
  id: string;
  name: string;
  isSecret: boolean;
  canEdit: boolean;
  grants: { project: LoginProject; mayWrite: boolean }[];
}

function homePath(name: string) {
  const path = name.replace(/^~(?=\/|$)/, HOME).replace(/\/+$/, '');
  if (path !== HOME && !path.startsWith(HOME + '/.')) return;
  if (path.slice(1).split('/').some(part => !part || part === '.' || part === '..')) return;
  return path;
}

// Keep neither values (even public ones) nor command lines in the settings state.
export function itemsOf(logins: readonly Login[], kind: Kind): Item[] {
  const items: Item[] = [];
  const seen = new Set<string>();
  for (const login of logins) {
    if (login.kind !== kind) continue;
    const name = kind === 'file' ? homePath(login.name) : login.name;
    if (!name) continue;
    const grants = login.permissions.filter(p => p.gives && p.at === null).map(({ project, mayWrite }) => ({ project, mayWrite }));
    // The host replaces variables by name. Only the first match in store order is replaceable.
    items.push({ id: login.id, name, isSecret: login.isSecret, canEdit: !seen.has(name), grants });
    seen.add(name);
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

const folders = ['.aws', '.azure', '.config/git', '.config/gh', '.config/glab-cli', '.config/opencode', '.config/gcloud'];
const common = [
  ...folders, '.gitconfig', '.git-credentials', '.npmrc', '.netrc', '.pypirc', '.cargo/credentials.toml', '.kube/config', '.docker/config.json',
  '.codex/config.toml', '.claude/settings.json',
].map(name => HOME + '/' + name);

export function bindingPath(name: string) {
  const path = homePath(name);
  if (!path || path === HOME || /[\p{Cc}\p{Cf}]/u.test(path)) return;
  if (/^\/root\/\.cauldron-(?:file-defaults\.json|variable-defaults\.json|binding-)/.test(path)) return;
  return path;
}

export function bindingType(path: string): 'File' | 'Folder' | undefined {
  if (folders.includes(path.slice(HOME.length + 1))) return 'Folder';
  if (common.includes(path) || PROGRAMS[path]) return 'File';
}

export function bindingPaths(items: Item[], selected: string[] = []) {
  const paths = [...common, ...Object.keys(PROGRAMS), ...items.map(item => item.name), ...selected];
  return [...new Set(paths.filter(path => bindingPath(path) === path))].sort();
}

export async function fileStatus(client: CauldronClient, path: string, signal: AbortSignal) {
  try {
    const { type } = await client.files.stat({ host: true }, path, { signal });
    return type === 'directory' ? 'Folder' : type === 'file' ? 'File' : type === 'symlink' ? 'Link' : 'Unsupported';
  } catch (error) {
    if (signal.aborted) throw error;
    return error instanceof ApiError && error.status === 404 ? 'Missing' : 'Unavailable';
  }
}

// A link in any component could take a grant outside its path.
export async function bindingStatus(client: CauldronClient, path: string, signal: AbortSignal): ReturnType<typeof fileStatus> {
  if (bindingPath(path) !== path) return 'Unsupported';
  const parent = path.slice(0, path.lastIndexOf('/'));
  if (parent !== HOME) {
    const status = await bindingStatus(client, parent, signal);
    if (status !== 'Folder') return status === 'File' ? 'Unsupported' : status;
  }
  return fileStatus(client, path, signal);
}

export async function createBinding(client: CauldronClient, path: string, type: 'File' | 'Folder', signal: AbortSignal) {
  const host = { host: true } as const;
  const status = await bindingStatus(client, path, signal);
  if (status === type) return;
  if (status !== 'Missing') throw new Error('Cannot create bind mount.');
  const parent = path.slice(0, path.lastIndexOf('/'));
  if (type === 'Folder' || parent !== HOME) {
    await client.files.createFolder(host, type === 'Folder' ? path : parent, { signal });
  }
  if (type === 'Folder') return;

  // A login may arrive between the lookup and creation. Never truncate that file.
  const temp = HOME + '/.cauldron-binding-' + crypto.randomUUID();
  await client.files.write(host, temp, new Uint8Array(), { mode: 0o600 });
  try {
    signal.throwIfAborted();
    await client.files.move(host, temp, path, { overwrite: false });
  } catch (error) {
    await client.files.remove(host, temp);
    if (!(error instanceof ApiError && error.status === 409 && await bindingStatus(client, path, signal) === type)) throw error;
  }
}

export const covers = (item: Item, name: string) => item.name === name || name.startsWith(item.name + '/');

export interface Need {
  name: string;
  project: LoginProject;
  write: boolean;
}

export async function projectNeeds(client: CauldronClient, kind: Kind, signal: AbortSignal): Promise<Need[]> {
  const environments = await client.environments.list({ signal });
  const requests = await Promise.all(environments.map(async environment => {
    const needs = environment.needs.filter(need => need.kind === kind && need.state !== 'given' && need.state !== 'default'
      && (kind === 'variable' || homePath(need.name)?.startsWith(HOME + '/.')));
    if (!needs.length) return [];
    const { project } = await client.access.get(environment.name, { signal });
    return needs.map(({ name, write }) => ({ name, project, write }));
  }));
  return requests.flat();
}

// A recorded need can still say "allowed" after revocation. The current grants are authoritative.
export function requested(items: Item[], { name, project, write }: Need) {
  const path = homePath(name) ?? name;
  return !items.some(item => covers(item, path) && ((!item.isSecret && !write)
    || item.grants.some(grant => grant.project.id === project.id && (!write || grant.mayWrite))));
}
