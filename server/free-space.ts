// How much of this PC's disk is free. No page can see that: a browser's `navigator.storage.estimate()` says the same on a
// full disk and on an empty one. But Chrome deletes what pages have saved when little is free, so Cauldron wants to warn.

import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

/** In bytes. Not exactly how much is free, because nobody needs to know that. */
export interface DiskRoom {
  /** Less than this is free, or null if there is plenty. */
  lessThan: number | null;
  /** When less than this is free, Chrome deletes what pages have saved: 2 GB, or 10 % of a small disk. */
  deletesBelow: number;
}

/** `free` as Chrome counts it. */
export function describeRoom({ free, size }: { free: number; size: number }): DiskRoom {
  const deletesBelow = Math.min(2e9, Math.floor(size / 10));
  return { lessThan: [1, 1.5, 2].map((times) => times * deletesBelow).find((level) => free < level) ?? null, deletesBelow };
}

/** Above this, nobody needs to know it exactly. */
const PLENTY = 20e9;
/** On a Mac, the system can throw away some files when somebody needs the room, and Chrome counts that as free. */
const AS_CHROME = `
  ObjC.import('Foundation');
  function run([folder]) {
    const key = 'NSURLVolumeAvailableCapacityForImportantUsageKey';
    return ObjC.unwrap($.NSURL.fileURLWithPath(folder).resourceValuesForKeysError([key], null).objectForKey(key)).toString();
  }`;

/** Of the disk that has the person's files. Browsers have theirs there, too, unless somebody has moved them. */
export async function roomOnDisk(folder: string = homedir()): Promise<DiskRoom> {
  const { bavail, blocks, bsize } = await statfs(folder);
  const [free, size] = [bavail * bsize, blocks * bsize];
  if (process.platform !== 'darwin' || free > PLENTY) return describeRoom({ free, size });
  const more = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', AS_CHROME, folder], { timeout: 5000 }).then(({ stdout }) => Number(stdout), () => 0);
  return describeRoom({ free: Math.max(free, more || 0), size });
}
