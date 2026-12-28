// Images with a copy of the project's files, as `COPY . .` makes them. No mount says where a file is in there. But what
// is the same file has the same content, and it is near the program.

import { posix } from 'node:path';
import type { Root } from './containers.ts';

/** Returns what `cksum` says of each file. Nothing for those that are not there. */
export type Checksums = (paths: string[]) => Promise<(string | undefined)[]>;

export interface Copy {
  root: Root;
  /** Somebody has changed one of the two since. Lines are not in the same place then. */
  isSame: boolean;
}

/**
 * Finds the file of the editor in another container. `folders` are where the program is and where it works, and
 * `project` is the folder of the project here. `isCopied` says no for what is known otherwise.
 */
export async function findCopy(path: string, project: string, folders: string[], here: Checksums, there: Checksums, isCopied: (path: string) => boolean = () => true): Promise<Copy | undefined> {
  const parts = posix.relative(project, path).split('/');
  if (parts[0] === '..') return undefined;
  // `api/app/main.py`, `app/main.py`, `main.py`. The longest that is there says the most.
  const ends = parts.map((_, at) => parts.slice(at).join('/'));
  const starts = [...new Set(folders.flatMap(andAbove))];
  const places = ends.flatMap((end) => starts.map((start) => ({ end, path: posix.join(start, end) }))).filter((place) => isCopied(place.path));
  const [[own], others] = await Promise.all([here([path]), there(places.map((place) => place.path))]);
  const found = places.map((place, at) => ({ ...place, sum: others[at] })).filter(({ sum }) => sum !== undefined);
  const best = found.find(({ sum }) => sum === own) ?? found[0];
  if (!best) return undefined;
  const without = (whole: string) => whole.slice(0, -best.end.length - 1) || '/';
  return { root: { local: without(path), remote: without(best.path) }, isSame: best.sum === own };
}

/** Not the root folder: the whole container is not a project. */
function andAbove(folder: string): string[] {
  const all: string[] = [];
  for (let one = folder; one !== '/' && one !== '.'; one = posix.dirname(one)) all.push(one);
  return all;
}

/** For `sh`: one line for each file, and an empty one if it is not there. */
export const CHECKSUMS = 'for file; do { [ -f "$file" ] && cksum < "$file"; } || echo; done';
