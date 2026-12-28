// What of a folder stays on this computer, as the project says it later.

import { computer } from '../computer.ts';
import { plural } from '../format.ts';
import type { Left } from './folder.ts';

type Entry = { path: string; reason: string };

const REASONS: Record<Left['reason'], string> = {
  ignored: 'is large, and .gitignore names it',
  forThisPc: `has programs for this ${computer}, and Linux gets its own`,
};
const UNREADABLE = 'could not be read';

/** wci keeps this next to the name of the folder, so it must not be long. */
const MOST = { entries: 50, bytes: 4096 };
const MOST_NAMES = 10;

export const shortened = (left: Left[]): Entry[] => fitting(left.map(({ path, reason }) => ({ path, reason: REASONS[reason] })));

/** Somebody has agreed to go on without these files. They come first, and their number is always right. */
export function withUnreadable(files: string[], left: Entry[]): Entry[] {
  for (let named = Math.min(files.length, MOST_NAMES); ; named--) {
    const others = files.length - named;
    const names = others ? [...files.slice(0, named), named ? `and ${plural(others, 'more file')}` : plural(others, 'file')] : files;
    const entries = names.map((path) => ({ path, reason: UNREADABLE }));
    if (named === 0 || fitting(entries).length === entries.length) return fitting([...entries, ...left]);
  }
}

export const hasUnreadable = (left: Entry[]): boolean => left.some(({ reason }) => reason === UNREADABLE);

function fitting(entries: Entry[]): Entry[] {
  let size = 2;
  const end = entries.findIndex((entry, i) => i === MOST.entries || (size += new TextEncoder().encode(JSON.stringify(entry)).length + 1) > MOST.bytes);
  return end < 0 ? entries : entries.slice(0, end);
}
