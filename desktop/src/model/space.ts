// Groups stored data by what would be lost on removal.

import { freedWithout, type Environment, type Kept, type KeptThing, type MachineSpace, type Returns } from '@cauldron/api-client';
import { isFull, isOwnLimit, roomOf } from '../../../extension/container-tools/src/room-words.ts';
import { listed, type Item, type Project } from './items.ts';
import { plural } from './format.ts';

/** A volume keeps a few megabytes for itself after its files are gone. Nobody can free those, so they count with the project. */
const REST_OF_CACHE = 5e6;

export type RowIcon = 'image' | 'volume' | 'container' | 'build' | 'programs' | 'project' | 'home';

export interface Row {
  id: string;
  icon: RowIcon;
  name: string;
  /** What it is, in a few words. */
  about: string;
  /** What is counted of it. A layer that several rows have counts in one of them. */
  size: number;
  /** Something of it has no size yet. */
  isCounting: boolean;
  /** Null if nobody has taken note of it. */
  lastUsed: number | 'now' | null;
  returns: Returns;
  /** These go together. */
  things: KeptThing[];
}

export interface Part {
  icon: RowIcon;
  name: string;
  about: string;
  /** Null if it counts in another row. */
  size: number | null;
}

export interface UsedRow extends Row {
  kind: 'project' | 'container' | 'own';
  parts: Part[];
}

export interface Space {
  /** Nobody uses these, and they come back when somebody needs them. */
  back: Row[];
  /** Nobody uses these, and nothing can make them again. */
  only: Row[];
  used: UsedRow[];
  size: number;
  isCounting: boolean;
  /** Listed bytes by category. */
  shares: Share[];
  /** Measured bytes without a row. They cannot be selected for removal. */
  other: number;
  /** False when listed sizes exceed the measurement. */
  hasBreakdown: boolean;
}

export interface Share {
  id: 'image' | 'volume' | 'container' | 'build' | 'own' | 'programs';
  name: string;
  size: number;
  /** The filter with this text shows them. */
  find: string;
}

interface Sources {
  kept: Kept;
  projects: readonly Project[];
  others: readonly Item[];
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

export function spaceWarning(disk: MachineSpace): string | undefined {
  if (disk.isDiskFull) return 'Changes can’t be saved while the disk is full.';
  if (!isFull(disk)) return roomOf(disk, 'enough') === 'enough' ? undefined : 'Low disk space';
  // The shared full threshold still permits a small write.
  if (disk.free > 0) return 'Changes may fail to save.';
  if (isOwnLimit(disk)) return 'The disk limit prevents saving changes.';
  if (disk.most != null && disk.most <= disk.used) return 'The browser quota prevents saving changes.';
  return 'No space remains to save changes.';
}

export function sortKept({ kept, projects, others }: Sources): Space {
  const owners = ownersOf(kept, projects, others);
  const busy = new Set(kept.things.filter(({ kind, isBusy }) => kind === 'container' && isBusy).map(({ id }) => id));
  const [loose, held] = split(kept.things, (thing) => !owners.has(thing));
  const drafts = [
    ...usedDrafts(held, owners, projects),
    ...loose.filter(({ kind }) => kind !== 'build').map((thing) => looseDraft(thing, busy)),
    ...buildDrafts(loose),
  ];
  const sizes = countOnce(kept, drafts);
  const rows = drafts.map((draft) => finish(draft, sizes, owners));
  const used = rows.filter((row): row is UsedRow => 'parts' in row);
  const free = rows.filter((row) => !('parts' in row));
  const shares = sharesOf(sizes);
  const listedSize = sum(shares.map(({ size }) => size));
  // The disk measures usage separately. File lengths in kept.total include reserved space.
  const size = kept.used ?? listedSize;
  return {
    back: free.filter(({ returns }) => returns !== 'never').sort(bySize),
    only: free.filter(({ returns }) => returns === 'never').sort(bySize),
    used: used.sort((a, b) => Number(a.kind === 'own') - Number(b.kind === 'own') || bySize(a, b)),
    size,
    isCounting: kept.used == null && rows.some(({ isCounting }) => isCounting),
    shares,
    other: Math.max(0, size - listedSize),
    hasBreakdown: listedSize <= size,
  };
}

/** Always in this order, so that each one keeps its color. */
const SHARES: Omit<Share, 'size'>[] = [
  { id: 'image', name: 'Images', find: 'image' },
  { id: 'volume', name: 'Volumes', find: 'volume' },
  { id: 'container', name: 'Containers', find: 'container' },
  { id: 'build', name: 'Build cache', find: 'build cache' },
  { id: 'own', name: 'Cauldron files', find: 'Cauldron files' },
  { id: 'programs', name: 'Program cache', find: 'program cache' },
];

function sharesOf(sizes: ReadonlyMap<KeptThing, number>): Share[] {
  const of = ({ kind, isOurs }: KeptThing): Share['id'] => (kind === 'programs' ? kind : isOurs || kind === 'home' || kind === 'moments' || kind === 'engine' || kind === 'other' ? 'own' : kind);
  return SHARES.map((share) => ({ ...share, size: sum([...sizes].flatMap(([thing, size]) => (of(thing) === share.id ? size : []))) }));
}

/** Whoever has used something this week will want it again. */
export const isTickedAtFirst = ({ returns, lastUsed }: Row, now = Date.now()): boolean => returns !== 'never' && lastUsed !== 'now' && (lastUsed ?? 0) < now - WEEK;

/** What is free again without these rows. Less than their sizes, if something else has the same layers. */
export function freedBy(kept: Kept, rows: readonly Pick<Row, 'things'>[]): number {
  // The rows can be from an earlier look.
  const going = new Set(rows.flatMap(({ things }) => things.map(keyOf)));
  return freedWithout(kept, new Set(kept.things.filter((thing) => going.has(keyOf(thing)))));
}

/** The same thing has the same one each time that somebody looks. */
export const keyOf = ({ kind, id }: KeptThing): string => `${kind}:${id}`;

const WAYS_BACK: Record<Returns, string> = { byItself: 'Created again when needed', pull: 'Pulled again when needed', build: 'Built again when needed', never: 'Can’t be restored' };
/** For the tooltip. The group of the row says already whether it comes back. */
export const wayBack = ({ returns }: Row): string => WAYS_BACK[returns];

/** Whether a row has a text in anything that somebody can read in it. */
export function hasText(row: Row, text: string): boolean {
  const wanted = text.trim().toLowerCase();
  const parts = 'parts' in row ? (row as UsedRow).parts : [];
  const words = [row.name, row.about, row.icon, wayBack(row), ...row.things.flatMap(({ id, names }) => [id, ...names]), ...parts.flatMap(({ name, about, icon }) => [name, about, icon])];
  return words.some((word) => word.toLowerCase().includes(wanted));
}

/** Docker makes up long names for volumes without one. */
export const shortName = (name: string): string => name.replace(/^sha256:/, '').replace(/^([0-9a-f]{12})[0-9a-f]{52}$/, '$1');

/** Who needs something: a project, a container without one, or Cauldron itself. */
interface Owner {
  id: string;
  kind: UsedRow['kind'];
  name: string;
}

const CAULDRON: Owner = { id: 'own', kind: 'own', name: 'Cauldron files' };

/** For each thing in use, everybody who needs it. The others are not in the map. */
function ownersOf({ things }: Kept, projects: readonly Project[], others: readonly Item[]): Map<KeptThing, Owner[]> {
  const projectOwners = new Map(projects.map(({ name }): [string, Owner] => [name, { id: `project:${name}`, kind: 'project', name }]));
  const containerNames = new Map(things.filter(({ kind }) => kind === 'container').map(({ id, names }) => [id, names[0] ?? shortName(id)]));
  const items = new Map([...projects.flatMap(({ items }) => items), ...others].flatMap((item) => (item.container ? [[item.container.Id, item] as const] : [])));
  const ownerOfContainer = (id: string, project: string | null): Owner => {
    const item = items.get(id);
    const name = item?.project ?? project;
    if (name && projectOwners.has(name)) return projectOwners.get(name)!;
    return { id: `container:${id}`, kind: 'container', name: containerNames.get(id) ?? shortName(id) };
  };
  const byContainer = new Map(things.filter(({ kind }) => kind === 'container').map((thing) => [thing.id, ownerOfContainer(thing.id, thing.project)]));
  const volumes = new Map(projects.flatMap(({ name, environment }) => (environment?.volume ? [[environment.volume, projectOwners.get(name)!] as const] : [])));

  const owners = new Map<KeptThing, Owner[]>();
  for (const thing of things) {
    // Its project does not lose anything without it, so it is among those that come back.
    if (thing.isCache && (thing.size ?? 0) > REST_OF_CACHE) continue;
    const known = everyOne(thing.neededBy.flatMap((id) => byContainer.get(id) ?? []));
    if (thing.kind === 'container') known.push(byContainer.get(thing.id)!);
    if (thing.kind === 'volume') {
      const project = volumes.get(thing.id) ?? (thing.project ? projectOwners.get(thing.project) : undefined);
      if (project && !known.includes(project)) known.unshift(project);
    }
    const isForItself = thing.isOurs || ['home', 'engine', 'moments', 'other'].includes(thing.kind);
    if (isForItself && thing.kind !== 'programs') owners.set(thing, [CAULDRON]);
    else if (known.length > 0) owners.set(thing, known);
  }
  letGoOfStopped(owners);
  return owners;
}

/** A container that has stopped holds only its own changes, if everything that it needs is there for others too. */
function letGoOfStopped(owners: Map<KeptThing, Owner[]>): void {
  for (const [thing, [owner]] of [...owners]) {
    if (thing.kind !== 'container' || thing.isBusy || owner!.kind !== 'container') continue;
    const needs = [...owners.values()].filter((all) => all.some(({ id }) => id === owner!.id));
    const isAlone = needs.some((all) => all.length === 1 && all !== owners.get(thing));
    if (isAlone) continue;
    owners.delete(thing);
    for (const [other, all] of owners) owners.set(other, all.filter(({ id }) => id !== owner!.id));
  }
}

/** A row before anybody knows how large it is. */
type Draft = Omit<Row, 'size' | 'isCounting'> & { owner?: Owner; environment?: Environment };

function usedDrafts(held: readonly KeptThing[], owners: Map<KeptThing, Owner[]>, projects: readonly Project[]): Draft[] {
  const all = everyOne([...owners.values()].flat());
  return all.map((owner): Draft => {
    const things = held.filter((thing) => owners.get(thing)!.some(({ id }) => id === owner.id));
    const project = owner.kind === 'project' ? projects.find(({ name }) => name === owner.name) : undefined;
    const isBusy = things.some(({ kind, isBusy }) => kind === 'container' && isBusy);
    const image = things.find(({ kind }) => kind === 'image')?.names[0] ?? '';
    const about = owner.kind === 'own' ? '' : owner.kind === 'project' ? plural(things.filter(({ kind }) => kind === 'container').length, 'container') : image;
    return {
      id: owner.id,
      icon: owner.kind === 'own' ? 'home' : owner.kind,
      name: owner.name,
      about,
      lastUsed: owner.kind === 'own' || isBusy ? 'now' : latest(things.filter(({ kind }) => kind !== 'image')),
      returns: 'never',
      things,
      owner,
      environment: project?.environment,
    };
  });
}

/** `busy` are the containers that run. */
function looseDraft(thing: KeptThing, busy: ReadonlySet<string>): Draft {
  const { kind, id, names, isBusy, lastUsed, returns } = thing;
  const common = { id: keyOf(thing), things: [thing], returns, lastUsed: isBusy ? ('now' as const) : lastUsed };
  const name = names.map(shortName).join(', ') || shortName(id);
  if (kind === 'programs') return { ...common, icon: 'programs', name: 'Program cache', about: '', lastUsed: 'now' };
  if (thing.isCache) {
    const isUsed = thing.neededBy.some((id) => busy.has(id));
    return { ...common, icon: 'volume', name: thing.project ? `${thing.project} cache` : name, about: '', ...(isUsed && { lastUsed: 'now' }) };
  }
  if (kind === 'container') return { ...common, icon: 'container', name, about: '' };
  if (kind === 'volume') return { ...common, icon: 'volume', name, about: returns === 'never' ? leftBy(thing) : 'empty' };
  return { ...common, icon: 'image', name, about: [names.length > 0 ? '' : 'untagged', IMAGE_FROM[returns]].filter(Boolean).join(', ') };
}

const IMAGE_FROM: Record<Returns, string> = { byItself: '', pull: 'pulled', build: 'built', never: 'not pulled or built' };

/** `todo-mysql-1 · mysql:9` */
function leftBy({ lastUser }: KeptThing): string {
  return lastUser ? `${lastUser.container}${lastUser.image ? ` · ${lastUser.image}` : ''}` : '';
}

/** One row for all steps of a project. Nobody knows a single one of them. */
function buildDrafts(loose: readonly KeptThing[]): Draft[] {
  const groups = Map.groupBy(loose.filter(({ kind }) => kind === 'build'), ({ project }) => project);
  return [...groups].map(([project, things]) => ({
    id: `build:${project ?? ''}`,
    icon: 'build',
    name: project ? `${project} build cache` : 'Build cache',
    about: plural(things.length, 'step'),
    lastUsed: things.some(({ isBusy }) => isBusy) ? 'now' : latest(things),
    returns: 'build',
    things,
  }));
}

/** What each thing takes. A layer counts for the first one that has it, and what is in use comes first. */
function countOnce({ layers }: Kept, drafts: readonly Draft[]): Map<KeptThing, number> {
  const left = new Map(layers.map(({ digest, size }) => [digest, size]));
  const sizes = new Map<KeptThing, number>();
  const rank = ({ owner, returns }: Draft) => (owner ? (owner.kind === 'own' ? 1 : 0) : returns === 'never' ? 2 : 3);
  const things = drafts.toSorted((a, b) => rank(a) - rank(b)).flatMap(({ things }) => things);
  // An image has the layers of its steps. What is only for builds comes after it.
  for (const thing of [...things.filter(({ kind }) => kind !== 'build'), ...things.filter(({ kind }) => kind === 'build')]) {
    if (sizes.has(thing)) continue;
    let size = thing.size ?? 0;
    for (const digest of thing.layers) {
      size += left.get(digest) ?? 0;
      left.delete(digest);
    }
    sizes.set(thing, size);
  }
  return sizes;
}

function finish(draft: Draft, sizes: ReadonlyMap<KeptThing, number>, owners: ReadonlyMap<KeptThing, Owner[]>): Row | UsedRow {
  const { owner, environment, ...row } = draft;
  const counted = owner ? row.things.filter((thing) => owners.get(thing)![0]!.id === owner.id) : row.things;
  const known = { ...row, size: sum(counted.map((thing) => sizes.get(thing)!)), isCounting: counted.some(({ size }) => size === null) };
  // The number would look like a mistake.
  const isShared = known.size === 0 && row.things.some(({ kind, layers }) => kind === 'image' && layers.length > 0);
  if (!owner) return isShared ? { ...known, about: [known.about, 'all layers shared'].filter(Boolean).join(', ') } : known;
  return { ...known, kind: owner.kind, parts: partsOf(row.things, owner, environment, sizes, owners) };
}

function partsOf(things: readonly KeptThing[], owner: Owner, environment: Environment | undefined, sizes: ReadonlyMap<KeptThing, number>, owners: ReadonlyMap<KeptThing, Owner[]>): Part[] {
  const part = (thing: KeptThing, icon: RowIcon, name: string, about = ''): Part => {
    const all = owners.get(thing)!;
    const also = all.filter(({ id }) => id !== owner.id).map(({ name }) => name);
    const words = [about, also.length > 0 ? `shared with ${listed(also)}` : ''].filter(Boolean).join(', ');
    return { icon, name, about: words, size: all[0]!.id === owner.id ? sizes.get(thing)! : null };
  };
  const nameOf = ({ id, names }: KeptThing) => names.map(shortName).join(', ') || shortName(id);
  const ofKind = (kind: KeptThing['kind']) => things.filter((thing) => thing.kind === kind);
  const bySize = (a: Part, b: Part) => (b.size ?? 0) - (a.size ?? 0);

  const containers = ofKind('container');
  const users = (thing: KeptThing) => containers.filter(({ id }) => thing.neededBy.includes(id)).map(nameOf);
  const volumes = ofKind('volume').map((thing) => {
    if (thing.id === environment?.volume) return part(thing, 'volume', PROJECT_FILES);
    return part(thing, 'volume', nameOf(thing), owner.kind === 'project' ? listed(users(thing)) : '');
  });
  const images = ofKind('image').map((thing) => part(thing, 'image', nameOf(thing), thing.returns === 'build' ? 'built' : ''));
  const changed: Part[] =
    containers.length === 0
      ? []
      : [{ icon: 'container', name: containers.length === 1 ? nameOf(containers[0]!) : plural(containers.length, 'container'), about: 'changed files', size: sum(containers.map((thing) => sizes.get(thing)!)) }];
  const own = (['home', 'moments', 'engine', 'other'] as const).flatMap((kind) => ofKind(kind).map((thing) => part(thing, 'home', ...OWN_THINGS[kind])));
  return [...volumes.sort(bySize), ...images.sort(bySize), ...changed, ...own];
}

/** The volume of a project with its files. */
export const PROJECT_FILES = 'Environment files';

const OWN_THINGS: Record<'home' | 'moments' | 'engine' | 'other', [name: string, about: string]> = {
  home: ['Home folder', 'logins, settings'],
  moments: ['Saved moments', ''],
  engine: ['Lists and logs', ''],
  other: ['Other', ''],
};

function split<T>(all: readonly T[], isFirst: (one: T) => boolean): [T[], T[]] {
  return [all.filter(isFirst), all.filter((one) => !isFirst(one))];
}

/** Without those with the same ID as an earlier one. */
const everyOne = <T extends { id: string }>(all: readonly T[]): T[] => [...new Map(all.map((one) => [one.id, one])).values()];
const sum = (sizes: readonly number[]): number => sizes.reduce((sum, size) => sum + size, 0);
const latest = (things: readonly KeptThing[]): number | null => things.reduce<number | null>((last, { lastUsed }) => (lastUsed === null ? last : Math.max(last ?? 0, lastUsed)), null);
const bySize = (a: Row, b: Row): number => b.size - a.size;
