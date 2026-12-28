// What the field says about an image, as soon as its registry has said what is in it.

import type { FoundImage, ImageLook } from '@cauldron/api-client';
import { readWish, searchFor, searchTermOf, type Reading, type Suggestion } from '@cauldron/shared';
import { descriptionOf, nearestKnown, worthOffering } from './known-images.ts';
import { aboutPlan, planOf, planOfCommand, portsInTheWay, withFreePorts, type Around } from './run-plan.ts';
import { fromCommand, isCommand } from './run-options.ts';

/** `none` if the registry has no such image. Otherwise the text says why nobody knows. */
export type Look = { image: string } & ({ look: ImageLook } | { none: true } | { problem: string });

/** A repository name can also be an image. In Clone Repository only the Git actions apply. */
export function cloneOffers(text: string): Reading {
  if (!text.trim()) return { suggestions: [] };
  const { suggestions } = readWish(text, { projects: [], templates: [], images: [] });
  const clones = suggestions.filter(({ wish }) => wish.does === 'create' && 'git' in wish.from);
  return clones.length ? { suggestions: clones } : { suggestions: [], hint: 'Invalid Git URL' };
}

/** The image that is worth asking for. Not for each name that somebody is still typing. */
export function imageToLookAt(suggestions: readonly Suggestion[], text: string): string | undefined {
  const [first] = suggestions.flatMap(({ wish }) => (wish.does === 'run' && !isCommand(wish.image) ? wish.image : []));
  return first && !isOnTheWay(first, text) ? first : undefined;
}

/** What to search for while somebody types, because it is not the name of an image. */
export function termToSearch([first]: readonly Suggestion[], found: Look | undefined): string | undefined {
  if (first?.wish.does === 'search') return first.wish.image;
  return first?.wish.does === 'run' && found?.image === first.wish.image && 'none' in found ? searchTermOf(found.image) : undefined;
}

/** `Run nginx`, while the field only has `ngi`. */
const isOnTheWay = (image: string, text: string): boolean => image !== text.trim() && image.startsWith(text.trim().toLowerCase());

/** How many of those that a search has found stand below the field. */
const MOST_FOUND = 3;

/** The lines keep their places, and what is only possible with some images is the last one. */
export function describeOffers(suggestions: readonly Suggestion[], text: string, found: Look | undefined, around: Around, searched: readonly FoundImage[] = []): Suggestion[] {
  const [first] = suggestions;
  if (first?.wish.does === 'search') return [first, ...finds(searched), ...suggestions.slice(1)];
  if (first?.wish.does === 'run' && found?.image === first.wish.image && 'none' in found) return withoutImage(suggestions, found.image, searched);
  return suggestions.flatMap((suggestion): Suggestion[] => {
    const { wish } = suggestion;
    if (wish.does === 'create' && 'image' in wish.from) {
      const hasTools = found?.image === wish.from.image && 'look' in found && Object.keys(found.look.config.ExposedPorts ?? {}).length === 0;
      return hasTools ? [suggestion] : [];
    }
    if (wish.does !== 'run') return [suggestion];
    if (isCommand(wish.image)) return describeCommand(suggestion, wish.image, around, wish.asks);
    if (wish.asks) return [suggestion];
    if (isOnTheWay(wish.image, text)) return [{ ...suggestion, about: descriptionOf(wish.image) }];
    if (found?.image !== wish.image) return [suggestion];
    if ('look' in found) return [{ ...suggestion, about: aboutPlan(planOf(wish.image, found.look, around), found.look, around) }];
    return [{ ...suggestion, about: 'problem' in found ? found.problem : 'Not found, or needs a login' }];
  });
}

const finds = (searched: readonly FoundImage[], ...without: string[]): Suggestion[] =>
  worthOffering(searched).filter(({ name }) => !without.includes(name)).slice(0, MOST_FOUND).map(({ name, description }) => ({ icon: 'play', title: `Run ${name}`, about: description, wish: { does: 'run', image: name } }));

/** There is no such image. The first line is then what somebody has probably meant, and nothing runs the wrong name. */
function withoutImage(suggestions: readonly Suggestion[], image: string, searched: readonly FoundImage[]): Suggestion[] {
  const near = nearestKnown(image);
  const search = searchFor(searchTermOf(image));
  const others = suggestions.filter(({ wish }) => !(wish.does === 'run' && wish.image === image) && wish.does !== 'search' && !(wish.does === 'create' && 'image' in wish.from));
  if (near) return [{ icon: 'play', title: `Run ${near}`, about: `Docker Hub has no ${image}`, wish: { does: 'run', image: near } }, search, ...finds(searched, near), ...others];
  return [{ ...search, about: `${image} not found, or needs a login` }, ...finds(searched), ...others];
}

/** `Run redis as cache`, and `localhost:6379`. If somebody has that port, there is also the next free one. */
function describeCommand(suggestion: Suggestion, command: string, around: Around, asks = false): Suggestion[] {
  try {
    const { options, isInTerminal } = planOfCommand(command, around);
    if (asks) return [options.createOnly ? { ...suggestion, title: 'Create with Options…' } : suggestion];
    if (options.createOnly) return [{ ...suggestion, title: `Create ${options.name}`, about: options.name === options.image ? '' : options.image }];
    const [port] = options.ports;
    const title = `Run ${options.image}${options.name ? ` as ${options.name}` : ''}`;
    const answers = (outside = port?.outside) => (isInTerminal ? 'in a terminal' : outside ? `localhost:${outside.split(':').at(-1)}` : '');
    const taken = portsInTheWay(options.ports, around.containers);
    if (taken.length === 0) return [{ ...suggestion, title, about: answers() }];
    const instead = withFreePorts(command, taken);
    return [
      { ...suggestion, title, about: `port ${taken.map(({ owner, port }) => `${port} is taken by ${owner}`).join(', ')}` },
      ...(instead ? [{ ...suggestion, title: `${title} on port ${taken.map(({ free }) => free).join(' and ')}`, about: answers(fromCommand(instead).ports[0]?.outside), wish: { does: 'run', image: instead } as const }] : []),
    ];
  } catch (error) {
    return [asks ? suggestion : { ...suggestion, about: (error as Error).message }];
  }
}
