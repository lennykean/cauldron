// What the program in killed.ts writes, so that crash.test.ts can tell what has to be there.
// copies.test.ts does the same with a copy.
import { noise, sha256 } from '../images/registry.ts';
import { LIBRARY } from './image.ts';
import type { Files } from './rig.ts';

export const ID = 'a'.repeat(64);

/** Files in the container's own layer, some of which replace those of the image, and in a volume. */
export const PATHS = [
  ...Array.from({ length: 12 }, (_, i) => `/data/file ${i}`),
  ...Array.from({ length: 6 }, (_, i) => `/home/file ${i}`),
  '/etc/name',
  '/lib/large',
];

/** Sizes at which something else happens: data in the journal, in blocks, in both. */
const SIZES = [0, 10, 4095, 4096, 5000, 16_384, 16_385, 40_000, 65_536, 70_001, 300_000];

/** Numbers that depend on nothing else than these two. */
function mix(seed: number, number: number): number {
  let value = Math.imul(seed ^ 0x5bd1e995, 0x9e3779b1) ^ Math.imul(number, 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 15), 0x2c1b3c6d);
  return (value ^ (value >>> 13)) >>> 0;
}

export function step(seed: number, number: number): { path: string; content: Uint8Array } {
  const chance = mix(seed, number);
  return { path: PATHS[chance % PATHS.length], content: noise(SIZES[(chance >>> 8) % SIZES.length], chance | 1) };
}

/** By their paths. Null if a file does not exist. */
type Contents = Map<string, Uint8Array | null>;

/** Reads everything that the steps can change. */
export const look = (files: Files): Contents => new Map(PATHS.map((path) => [path, files.bytes(path)]));

/** What the image has. */
const BEFORE: Contents = new Map<string, Uint8Array>([['/etc/name', new TextEncoder().encode('above')], ['/lib/large', LIBRARY]]);

/**
 * Whether these files are as they were at one moment: all steps before it have happened, a part of
 * the next one, and none of those after it.
 */
export function isPossible(seed: number, moment: number, actual: Contents): boolean {
  const expected: Contents = new Map(BEFORE);
  for (let number = 1; number < moment; number++) {
    const { path, content } = step(seed, number);
    expected.set(path, content);
  }
  const last = moment > 0 ? step(seed, moment) : null;
  return [...actual].every(([path, content]) => {
    if (isSame(content, expected.get(path) ?? null)) return true;
    // The file is replaced in steps: it becomes empty, and then it grows.
    return path === last?.path && content !== null && isSame(content, last.content.subarray(0, content.length));
  });
}

export const describe = (files: Contents): string =>
  [...files].map(([path, content]) => `${path}: ${content && `${content.length} bytes, ${sha256(content)}`}`).join('\n');

const isSame = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
  a === null || b === null ? a === b : a.length === b.length && Buffer.compare(a, b) === 0;
