// The lines of the list of everything: projects, with their containers below them if they are open, and at the same
// level the containers that belong to none.

import { imageOf, nameOf } from '@cauldron/shared';
import { groupsOf, statusOfItem, type Item, type Project } from './items.ts';
import { placeOf, wholeOriginOf } from './project-page.ts';

export type Entry = { id: string; project: Project; isOpen: boolean; /** Those that can be seen below it. */ items: Item[] } | { id: string; project?: undefined; item: Item };

/** Whether somebody means this with what they have typed. An address means the project that comes from it. */
const isMeant = (name: string, words: string[], address = '') => words.every((word) => name.toLowerCase().includes(word) || (!!address && address === placeOf(word).toLowerCase()));

const wordsOf = (text: string): string[] => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

const addressOf = ({ environment }: Project): string => (environment?.git?.address ? placeOf(environment.git.address).toLowerCase() : '');

/**
 * Only what has all words of `text` in its name, its image or its address. If a container has them and its project does
 * not, only that container is below it.
 */
export function entriesOf(projects: readonly Project[], others: readonly Item[], text: string, isOpen: (project: Project) => boolean): Entry[] {
  const words = wordsOf(text);
  const fits = (...texts: string[]) => words.every((word) => texts.some((text) => text.toLowerCase().includes(word)));
  const fitsItem = ({ name, container, plan }: Item) => fits(name, container ? nameOf(container) : '', container ? imageOf(container) : (plan?.image ?? ''));
  return [
    ...projects.flatMap((project): Entry[] => {
      const { name, environment, items } = project;
      if (fits(name, environment ? wholeOriginOf(environment) : '') || isMeant(name, words, addressOf(project))) {
        const opens = isOpen(project);
        return [{ id: name, project, isOpen: opens, items: opens ? items : [] }];
      }
      const found = items.filter(fitsItem);
      return found.length > 0 ? [{ id: name, project, isOpen: true, items: found }] : [];
    }),
    ...others.filter(fitsItem).map((item): Entry => ({ id: item.id, item })),
  ];
}

/** Compose acts on the whole group even when the search shows only one service. */
export function childrenOf(project: Project, visible: readonly Item[]) {
  const { own, groups } = groupsOf(project.items);
  const shown = new Set(visible);
  const matches = (item: Item) => shown.has(item);
  return {
    own: own.filter(matches),
    groups: groups.map((group) => ({ group, items: group.items.filter(matches) })).filter(({ items }) => items.length > 0),
  };
}

/** While somebody types, those come first whose name begins like that. Images and containers can have the same letters. */
export function bestFirst(entries: readonly Entry[], text: string): Entry[] {
  const typed = text.trim().toLowerCase();
  const rank = (entry: Entry) => {
    const at = (entry.project ? entry.id : entry.item.name).toLowerCase().indexOf(typed);
    return at === 0 ? 0 : at > 0 ? 1 : 2;
  };
  return entries.toSorted((a, b) => rank(a) - rank(b));
}

/** In the order in which they can be seen. */
export const idsOf = (entries: readonly Entry[]): string[] => entries.flatMap((entry) => (entry.project ? [entry.id, ...entry.items.map(({ id }) => id)] : entry.id));

/** Whoever types `postgres:17` means the image, although it is also in the list. With a name, they mean what has it. */
export const hasNamed = (entries: readonly Entry[], text: string): boolean => entries.some((entry) => isMeant(entry.project ? entry.id : entry.item.name, wordsOf(text), entry.project && addressOf(entry.project)));

/** Whoever sees a project that needs somebody wants to know why. */
export const needsSomebody = ({ items }: Project): boolean => items.some((item) => ['failed', 'asks'].includes(statusOfItem(item)));

/**
 * Whatever is on the page already stays where it is, so that nothing moves under the pointer. `before` has the IDs in
 * their last order. What is new comes first, and at the beginning the project of this window, and then what somebody has
 * used last.
 */
export function inOrder(entries: readonly Entry[], before: readonly string[], place?: string): Entry[] {
  const places = new Map(before.map((id, i) => [id, i]));
  const placeOf = ({ id }: Entry) => places.get(id) ?? -1;
  const isHere = ({ id }: Entry) => Number(id === place);
  const compare = (a: number, b: number) => (a === b ? 0 : a - b);
  return entries.toSorted((a, b) => compare(placeOf(a), placeOf(b)) || isHere(b) - isHere(a) || compare(lastUsed(b), lastUsed(a)));
}

const createdOf = ({ container, plan }: Item): number => (container ? container.Created * 1000 : (plan?.since ?? 0));

function lastUsed(entry: Entry): number {
  if (!entry.project) return createdOf(entry.item);
  const { environment, items } = entry.project;
  return environment?.used ?? environment?.created ?? Math.max(0, ...items.map(createdOf));
}
