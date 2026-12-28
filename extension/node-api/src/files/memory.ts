// Files that only exist in memory.

import path from 'path';
import type { Buffer } from 'buffer';
import { systemError, type Entry } from '../host.ts';
import { Stats, toBuffer } from './types.ts';

/** What is below this folder only exists in memory. Extensions can have their own storage there. */
export const MEMORY = '/dev/cauldron-memory';
const memory = new Map<string, { data: Buffer; modified: number }>();

/** From now on, this is what code for Node finds at this path. */
export function remember(file: string, data: Uint8Array | string): void {
  const name = path.normalize(file);
  const place = placeOf(name);
  if (place) Atomics.store(shared!, place.at, place.mark);
  else memory.set(name, { data: toBuffer(data), modified: Date.now() });
}

export function forget(file: string): boolean {
  const name = path.normalize(file);
  const place = placeOf(name);
  return place ? Atomics.compareExchange(shared!, place.at, place.mark, 0) === place.mark : memory.delete(name);
}

export function forgetFolder(folder: string): void {
  for (const file of memory.keys()) if (file === folder || file.startsWith(`${folder}/`)) memory.delete(file);
}

/**
 * Files below this folder are empty, but all threads that share their names see at once whether they are there. A
 * program that is busy can look at them, and so learn that nobody needs its answer any more.
 */
export const SHARED = `${MEMORY}/shared`;
let shared: Int32Array | undefined;

/** Has to be the same memory in each thread. Old names are forgotten when there are many new ones. */
export function shareNames(names: SharedArrayBuffer): void {
  shared = new Int32Array(names);
}

/** Undefined if this is not such a name. */
function placeOf(file: string): { at: number; mark: number } | undefined {
  if (!shared || !file.startsWith(`${SHARED}/`)) return undefined;
  let mark = 1;
  for (let i = SHARED.length; i < file.length; i++) mark = Math.imul(mark ^ file.charCodeAt(i), 0x01000193);
  // 0 is an empty place.
  return { at: (mark >>> 0) % shared.length, mark: mark || 1 };
}

export const isMemory = (file: string) => file === MEMORY || file.startsWith(`${MEMORY}/`);

/** Undefined if only the host can know. */
export function readMemory(file: string): Buffer | undefined {
  const found = memory.get(file);
  if (!found && isMemory(file)) throw systemError('ENOENT', 'open', file);
  return found?.data;
}

/** Undefined if only the host can know. */
export function statMemory(file: string): Stats | undefined {
  const found = memory.get(file);
  const about = { mode: 0o644, user: 0, group: 0 };
  const place = placeOf(file);
  if (place && Atomics.load(shared!, place.at) === place.mark) return new Stats({ ...about, type: 'file', size: 0, modified: 0 });
  if (found) return new Stats({ ...about, type: 'file', size: found.data.length, modified: found.modified });
  if (!isMemory(file)) return undefined;
  if (file === MEMORY || listMemory(file).length > 0) return new Stats({ ...about, type: 'directory', size: 0, modified: 0 });
  throw systemError('ENOENT', 'stat', file);
}

export function listMemory(folder: string): Pick<Entry, 'name' | 'type'>[] {
  const below = [...memory.keys()].filter((file) => file.startsWith(`${folder}/`)).map((file) => file.slice(folder.length + 1).split('/') as [string, ...string[]]);
  return [...new Map(below.map(([name, ...rest]) => [name, { name, type: rest.length ? 'directory' as const : 'file' as const }])).values()];
}
