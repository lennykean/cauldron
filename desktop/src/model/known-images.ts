// Well-known images, for whoever types a name, and for engines that cannot search Docker Hub. And which ones of those
// that a search has found come first.

import { TERMINAL } from '@cauldron/shared';
import type { FoundImage } from '@cauldron/api-client';
import list from './known-images.json' with { type: 'json' };

/** From Docker Hub. */
type Entry = [name: string, description: string, stars: number, official: boolean];

const known = (list as Entry[]).map(([name, description, star_count, is_official]): FoundImage => ({ name, description, star_count, is_official }));

export const isKnown = (name: string) => known.some((image) => image.name === name);

/** The most popular ones first. */
export const knownNames: readonly string[] = known.map(({ name }) => name);

/** Without the dot at the end, because it stands behind a name. */
export const descriptionOf = (name: string): string => known.find((image) => image.name === name)?.description.trim().replace(/\.$/, '') ?? '';

/** What somebody has probably meant with a name that does not exist: `postgres` for `postgress`. */
export function nearestKnown(name: string): string | undefined {
  const image = name.replace(/:[\w.-]+$/, '');
  const most = image.length < 5 ? 1 : 2;
  const near = knownNames.map((known) => ({ known, steps: stepsBetween(image, known, most) })).filter(({ steps }) => steps > 0 && steps <= most);
  return near.sort((a, b) => a.steps - b.steps)[0]?.known;
}

/** How many letters one has to add, remove or change. Beyond `most`, the number does not matter. */
function stepsBetween(a: string, b: string, most: number): number {
  if (Math.abs(a.length - b.length) > most) return Infinity;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let k = 1; k <= b.length; k++) next.push(Math.min(row[k]! + 1, next[k - 1]! + 1, row[k - 1]! + (a[i - 1] === b[k - 1] ? 0 : 1)));
    row = next;
  }
  return row.at(-1)!;
}

/** What has the word in its name comes first, and then what has the most stars. */
export function searchKnown(term: string): FoundImage[] {
  const wanted = term.toLowerCase().replace(/^(docker\.io\/)?library\//, '');
  const rank = ({ name }: FoundImage) => (name === wanted ? 0 : name.startsWith(wanted) ? 1 : name.includes(wanted) ? 2 : 3);
  return known.filter(({ name, description }) => name.includes(wanted) || description.toLowerCase().includes(wanted)).sort((a, b) => rank(a) - rank(b) || b.star_count - a.star_count);
}

/** Docker Hub puts many before the good ones that nobody has ever used. */
export const bestFirst = (found: readonly FoundImage[], term: string): FoundImage[] =>
  found.toSorted((a, b) => Number(b.name === term) - Number(a.name === term) || Number(b.is_official) - Number(a.is_official) || b.star_count - a.star_count);

export function runImages(here: ReadonlyMap<string, string[]>, found: FoundImage[], wanted: string, builtIn: boolean): FoundImage[] {
  const short = (name: string) => name.replace(/^docker\.io\//, '');
  const builtInName = (name: string) => builtIn && (name === TERMINAL || name === `${TERMINAL}:latest`);
  const support = (name: string) => name === 'cauldron/tools' || name.startsWith('cauldron/tools:');
  const matchesTerminal = (ref: string) => `docker.io/${ref}`.includes(wanted);
  const local = (name: string, description = ''): FoundImage => ({ name, description, star_count: 0, is_official: false });
  const own = new Map<string, FoundImage>();
  if (builtIn && matchesTerminal(`${TERMINAL}:latest`)) own.set(TERMINAL, local(TERMINAL, 'Built in'));
  // Preserve user tags even if the bundled latest tag uses the other spelling.
  for (const [name, tags] of here) {
    const repository = short(name);
    if (repository === '<none>' || support(repository)) continue;
    if (builtInName(repository)) {
      for (const tag of tags) {
        const ref = `${repository}:${tag}`;
        if (tag !== 'latest' && matchesTerminal(ref)) own.set(ref, local(ref));
      }
    } else if (name.includes(wanted) && !found.some((image) => image.name === name)) {
      own.set(name, local(name));
    }
  }
  return [...own.values(), ...found.filter(({ name }) => !support(short(name)) && !builtInName(short(name)) && !own.has(short(name)))];
}

/** With fewer stars, an image in place of another one could be from anybody. */
const TRUSTED_FROM = 10;
/** What to offer in place of an image that is not there. */
export const worthOffering = (found: readonly FoundImage[]): FoundImage[] => found.filter(({ is_official, star_count }) => is_official || star_count >= TRUSTED_FROM);

const official = (name: string, description: string): FoundImage => ({ name, description, star_count: 0, is_official: true });

/** What people often begin with. It is there before anybody has typed something. */
export const popular: FoundImage[] = [
  official('nginx', 'Web server and reverse proxy'),
  official('postgres', 'Relational database'),
  official('redis', 'Data store in memory, for caches and queues'),
  official('node', 'JavaScript outside of the browser'),
  official('python', 'Python, with pip'),
  official('alpine', 'Small Linux with a package manager'),
  official('debian', 'Linux with the biggest choice of packages'),
  official('busybox', 'A shell and small versions of the usual tools'),
  official('mariadb', 'Relational database, a relative of MySQL'),
  official('golang', 'Compiler and tools for Go'),
  official('httpd', 'The Apache web server'),
  official('hello-world', 'Says hello, and shows that everything works'),
];
