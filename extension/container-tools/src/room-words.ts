// When little can be saved any more, and what to say then.

import type { Machine } from '@cauldron/api-client';
import type { DiskRoom } from '../../../server/free-space.ts';

export type Space = NonNullable<Machine['space']>;
/** `little` is time to do something. With `almostNone`, the next programs soon cannot save. */
export type Room = 'enough' | 'little' | 'almostNone';

const GB = 1e9;
/** Below this, or below this part of the whole disk, little is left. */
const LITTLE = { bytes: 2 * GB, part: 0.05 };
/** But a small disk is not almost full from the beginning. */
const MOST_OF_SMALL = 0.25;
const ALMOST_NONE = 0.5 * GB;
/** Programs write and delete all the time. So there has to be this much more before it is enough again. */
const ENOUGH_AGAIN = 1.25;

export const freeOf = ({ free }: Space): number => free;

export function roomOf(space: Space, before: Room): Room {
  const free = freeOf(space);
  const size = space.size ?? Infinity;
  const little = size === Infinity ? LITTLE.bytes : Math.min(Math.max(LITTLE.bytes, LITTLE.part * size), MOST_OF_SMALL * size);
  if (isFull(space) || free < Math.min(ALMOST_NONE, little / 2)) return 'almostNone';
  return free < little * (before === 'enough' ? 1 : ENOUGH_AGAIN) ? 'little' : 'enough';
}

// Older engines always have a disk limit. New ones report the available capacity even with no limit.
export const diskLimit = (space: Space | null | undefined): number | undefined => space?.configured === false ? undefined : space?.size;

/** Current limit, or an initial suggestion for the form. */
export function diskLimitGB(space: Space): string {
  const limit = diskLimit(space);
  if (limit !== undefined) return String(limit / GB);
  const available = Math.floor((space.most ?? Infinity) / GB);
  return String(Math.max(1, Math.ceil(space.used / GB), Math.min(60, available)));
}

/** Offer Resize only if changing the limit can give programs more space. */
export function isOwnLimit(space: Space): boolean {
  const limit = diskLimit(space);
  return !space.isDiskFull && limit !== undefined && limit < (space.most ?? Infinity) && limit - space.used <= freeOf(space);
}

/** Nobody can do anything with less than 1 MB. */
export const isFull = (space: Space): boolean => space.isDiskFull === true || freeOf(space) < 1e6;

/** What somebody has typed as the new size, in bytes: `80`, `80 GB` or `1.5 TB`. */
export function readSize(text: string): number | undefined {
  const [, number, unit] = /^\s*(\d+(?:[.,]\d+)?)\s*(gb|tb)?\s*$/i.exec(text) ?? [];
  return number ? Number(number.replace(',', '.')) * (unit?.toLowerCase() === 'tb' ? 1000 : 1) * GB : undefined;
}

/** What is wrong with a new size, and what somebody should know about it. */
export function checkSize(text: string, { used, most }: Space): { problem?: string; note?: string } {
  const size = readSize(text);
  if (size === undefined || !Number.isFinite(size)) return { problem: 'Invalid disk size.' };
  if (size < GB) return { problem: 'At least 1 GB' };
  if (size < used) return { problem: `${sizeOf(used)} in use` };
  if (most != null && size > most) return { note: `Browser quota ≈ ${sizeOf(most)}` };
  return {};
}

/** `1.4 GB`, `60 GB` or `320 MB`. */
export const sizeOf = (bytes: number): string => (bytes >= GB ? `${(bytes / GB).toFixed(1).replace('.0', '')} GB` : `${Math.round(bytes / 1e6)} MB`);

export function warningFor(space: Space): string {
  if (space.isDiskFull && space.place === 'memory') {
    return `This private window is full (${sizeOf(space.used)}): nothing can be saved until something is deleted.`;
  }
  if (space.isDiskFull) {
    return withDanger(space, `This computer’s disk is full: nothing can be saved until something is deleted, here (${sizeOf(space.used)}) or elsewhere.`);
  }
  if (isOwnLimit(space)) {
    const [size, free] = [sizeOf(space.size!), freeOf(space)];
    return withDanger(space, isFull(space) ? `Cauldron’s disk of ${size} is full: nothing can be saved.` : `Only ${sizeOf(free)} of ${size} left on Cauldron’s disk.`);
  }
  return withDanger(space, `Only ${sizeOf(freeOf(space))} left for Cauldron in this ${space.place === 'memory' ? 'private window' : 'browser'}, ${sizeOf(space.used)} in use.`);
}

/** Without its promise, the browser can delete everything on a full disk, even while the page is open. */
const withDanger = ({ isKept, place }: Space, text: string): string => (isKept === false && place !== 'memory' ? `${text} The browser can also delete everything in Cauldron. ${BOOKMARK}` : text);

// Not with the keyboard: Cmd+D and Ctrl+D belong to the editor.
const BOOKMARK = 'Bookmark this page to prevent that.';
/** Nobody can see it otherwise. */
export const NOT_KEPT = `When this computer’s disk is nearly full, the browser can delete everything in Cauldron. ${BOOKMARK}`;

/** Cauldron's own images need about 100 MB. Before somebody has more than that, there is little to lose. */
const WORTH_KEEPING = 250e6;

/** Whether `NOT_KEPT` is worth saying. A bookmark does not help a private window, or if everything is deleted already. */
export const isInDanger = ({ isKept, place, used, deletion }: Space): boolean =>
  isKept === false && place !== 'memory' && deletion?.saved !== null && used > WORTH_KEEPING;

/** `true` when people have to hear that the browser could soon delete everything. `before` says whether they have. */
export const isDeletionNear = ({ lessThan, deletesBelow }: DiskRoom, before: boolean): boolean => lessThan !== null && (before || lessThan < 2 * deletesBelow);

export function deletionWarning({ lessThan, deletesBelow }: DiskRoom): string {
  const when = lessThan! > deletesBelow ? `below ${sizeOf(deletesBelow)}` : 'at any moment';
  return `Less than ${sizeOf(lessThan!)} free on this computer: ${when}, the browser can delete everything in Cauldron. ${BOOKMARK}`;
}

/** What to say about a window, in the status bar and in full. */
interface Notice {
  label: string;
  text: string;
}

const PRIVATE: Notice = {
  label: 'Private window: nothing is kept',
  text: 'Everything in Cauldron is gone when this private window closes, and each container, volume and image layer is limited to 1 GB.',
};
const UNSURE: Notice = {
  label: 'Limited to 1 GB each',
  text: 'This looks like a private window, so each container, volume and image layer is limited to 1 GB. If it is not one, please report this.',
};

export const DELETED: Notice = {
  label: 'Deleted by the browser: do not close this page',
  text: 'Everything in Cauldron was deleted, and nothing is saved any more. What is still open can be saved again until this page closes.',
};

const list = new Intl.ListFormat('en');

/** After what was open is saved again. `saved` is from `Deletion` in machine/src/types.ts. */
export function savedAgain(saved: string[]): string {
  // A capital letter has a + before it in the name of a file.
  const volumes = saved.flatMap((name) => /^volume-(.+)$/.exec(name)?.[1]?.replace(/\+(.)/g, (_, letter: string) => letter.toUpperCase()) ?? []);
  const named = volumes.filter((name) => !/^[0-9a-f]{64}$/.test(name));
  const others = volumes.length - named.length;
  const containers = saved.length - volumes.length;
  const count = (number: number, what: string) => (number ? [`${number} ${number === 1 ? what : what.replace(/^\w+/, '$&s')}`] : []);
  const names = named.length ? [`the volume${named.length === 1 ? '' : 's'} ${list.format(named)}`] : [];
  const what = [...names, ...count(others, 'volume without a name'), ...count(containers, 'container')];
  const rest = what.length ? ` except ${list.format(what)}` : '';
  return `The browser has deleted everything in Cauldron${rest}. ${BOOKMARK}`;
}

/** What was there before the start is gone. */
export const WAS_DELETED = `The browser has deleted everything in Cauldron: containers, volumes and your files. ${BOOKMARK}`;

/** What is special about where the files of this window are. */
export function noticeFor({ place, isDiskFull, deletion }: Space): Notice | undefined {
  if (deletion?.saved === null) return DELETED;
  if (place === 'memory') return PRIVATE;
  // On a full disk, nobody can find it out, and there is something more important to say.
  return place === 'unsure' && !isDiskFull ? UNSURE : undefined;
}
