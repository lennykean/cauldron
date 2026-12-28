import { ApiError, type CauldronClient } from '@cauldron/api-client';
import { HOME } from '../../model/secrets.ts';
import type { Questions } from '../../protocol.ts';
import { bindingPath, bindingPaths, bindingStatus, bindingType, covers, createBinding, itemsOf, type Item, type Kind } from './home-data.ts';

export interface HomeDefaults {
  variables: string[];
  bindings: { source: string; target: string; readOnly: boolean }[];
}

// Shared by separate settings and launch webviews. Only names live here. Access stays in logins.
const host = { host: true } as const;
const preference = (kind: Kind) => HOME + '/.cauldron-' + kind + '-defaults.json';

function validNames(kind: Kind, names: unknown): names is string[] {
  return Array.isArray(names) && names.every(name => typeof name === 'string'
    && (kind === 'variable' ? /^[A-Za-z_][A-Za-z0-9_]{0,299}$/.test(name) : bindingPath(name) === name));
}

export async function selection(client: CauldronClient, kind: Kind, signal?: AbortSignal): Promise<string[] | undefined> {
  const path = preference(kind);
  let info;
  try {
    info = await client.files.stat(host, path, { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
  if (info.type !== 'file') throw new Error('Invalid container defaults.');
  const bytes = await client.files.read(host, path, { signal });
  let names: unknown;
  try {
    names = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // JSON parser messages can include the file contents.
    throw new Error('Invalid container defaults.');
  }
  if (!validNames(kind, names)) throw new Error('Invalid container defaults.');
  return [...new Set(names)];
}

class DefaultsError extends Error {}

async function discard(client: CauldronClient, temp: string, staged?: string) {
  try {
    // A failed exchange may leave somebody else's edit in place of the staged file.
    if (staged !== undefined) {
      const info = await client.files.stat(host, temp);
      if (info.type !== 'file' || new TextDecoder().decode(await client.files.read(host, temp)) !== staged) {
        throw new DefaultsError('Check the previous defaults in ' + temp + '.');
      }
    }
    await client.files.remove(host, temp);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}

// Only the editor page shares its origin across windows. Settings frames can have opaque origins.
export async function updateHomeDefaults(client: CauldronClient, change: unknown): Promise<Questions['updateHomeDefaults']['answer']> {
  try {
    const { kind, names, previous } = change as Questions['updateHomeDefaults']['with'];
    if ((kind !== 'file' && kind !== 'variable') || !validNames(kind, names) || (previous !== null && !validNames(kind, previous))) {
      throw new DefaultsError('Invalid container defaults.');
    }
    await saveSelection(client, kind, names, previous ?? undefined);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof DefaultsError ? error.message : 'Cannot save defaults.' };
  }
}

let pending: Promise<void> | undefined;

export async function saveSelection(client: CauldronClient, kind: Kind, names: string[], previous: string[] | undefined) {
  const path = preference(kind);
  // Two Settings tabs can hold different snapshots. Keep the check and rename together.
  const save = async () => {
    const current = await selection(client, kind);
    if (JSON.stringify(current) !== JSON.stringify(previous)) throw new DefaultsError('Refresh the changed defaults before saving.');
    const temp = path + '.' + crypto.randomUUID();
    const contents = JSON.stringify(names);
    let staged: string | undefined;
    try {
      await client.files.write(host, temp, new TextEncoder().encode(contents), { mode: 0o600 });
      staged = contents;
      await client.files.move(host, temp, path, { overwrite: current !== undefined });
    } catch (error) {
      await discard(client, temp, staged);
      throw error;
    }
  };
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request('cauldron defaults ' + path, save);
  // A standalone host without browser locks can serialize its own callers.
  const writing = pending ? pending.then(save, save) : save();
  pending = writing;
  try {
    await writing;
  } finally {
    if (pending === writing) pending = undefined;
  }
}

type Choices = { defaults: HomeDefaults; available: HomeDefaults };

/** Only references. The caller supplies the destination project's engine ID, never a label or name. */
export async function readHomeDefaults(client: CauldronClient, projectId?: string, signal = new AbortController().signal): Promise<HomeDefaults> {
  return (await choices(client, projectId, signal, false)).defaults;
}

export function readHomeChoices(client: CauldronClient, projectId?: string, signal = new AbortController().signal): Promise<Choices> {
  return choices(client, projectId, signal, true);
}

async function choices(client: CauldronClient, projectId: string | undefined, signal: AbortSignal, includeUnchecked: boolean): Promise<Choices> {
  const { logins, lock } = await client.logins.list({ signal });
  if (lock === 'closed') throw new Error('Logins are locked.');
  const [variables, bindings] = await Promise.all([selection(client, 'variable', signal), selection(client, 'file', signal)]);
  const granted = (item: Item, write = false) => !!projectId && item.grants.some(g => g.project.id === projectId && (!write || g.mayWrite));
  const allowed = (item: Item) => !item.isSecret || granted(item);
  const names = itemsOf(logins, 'variable').filter(allowed).map(item => item.name);
  const files = itemsOf(logins, 'file');
  const hasGrant = (path: string) => files.some(item => covers(item, path) && granted(item));
  const selected = (path: string) => bindings?.includes(path) ?? true;
  const paths = bindingPaths(files, bindings).filter(path => includeUnchecked || selected(path));
  const mounts = await Promise.all(paths.map(async source => {
    const matching = files.filter(item => covers(item, source));
    if (!matching.some(allowed)) return [];
    // A public folder must not publish a private login beneath it.
    if (!hasGrant(source) && files.some(item => item.isSecret && (covers(item, source)
      || (item.name.startsWith(source + '/') && !hasGrant(item.name))))) return [];
    const readOnly = !matching.some(item => granted(item, true));
    const status = await bindingStatus(client, source, signal);
    if (status === 'Unavailable') throw new Error('Cannot load bind mounts.');
    if (status === 'Missing') {
      const type = bindingType(source);
      if (readOnly || !selected(source) || !type) return [];
      await createBinding(client, source, type, signal);
    } else if (status !== 'File' && status !== 'Folder') return [];
    return [{ source, target: '~' + source.slice(HOME.length), readOnly }];
  }));
  const available = { variables: [...new Set(names)], bindings: mounts.flat() };
  const defaults = {
    variables: available.variables.filter(name => variables?.includes(name) ?? true),
    bindings: available.bindings.filter(({ source }) => selected(source)),
  };
  return { defaults, available };
}
