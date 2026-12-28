// What takes the room: which stores belong to which container, volume, image or layer.
import { isCheckpointStore } from './disk-generation.ts';
import type { Stored } from './types.ts';

/** The name of a store says whose it is. See the table in docs/machine.md, "Stores". */
const OWNERS: [RegExp, Stored['kind'], (id: string) => string][] = [
  [/^container-([0-9a-f]+)\.(?:index|data|json|removed)$/, 'container', (id) => id],
  [/^volume-(.+)\.(?:index|data)$/, 'volume', (name) => volumeName(name)],
  [/^image-([0-9a-f]{64})\.(?:index|json)$/, 'image', (id) => `sha256:${id}`],
  [/^layer-([0-9a-f]{64})\.(?:index|tar)$/, 'layer', (digest) => `sha256:${digest}`],
  [/^(?:moments\.|gone-)/, 'moments', () => ''],
];

/**
 * The name of a volume as it is in the names of its stores. macOS and Windows do not distinguish `Data` and `data`,
 * so upper case becomes `+` and lower case. Docker does not allow `+` in a name.
 */
export const storeName = (volume: string): string => volume.replace(/[A-Z]/g, (letter) => `+${letter.toLowerCase()}`);
export const volumeName = (store: string): string => store.replace(/\+([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** Puts the stores together that belong to the same thing. Those of nobody keep their own names. */
export function storedThings(sizes: Iterable<[store: string, size: number]>): Stored[] {
  const things = new Map<string, Stored>();
  for (const [store, size] of sizes) {
    const owner = OWNERS.find(([pattern]) => pattern.test(store));
    const [kind, id] = owner
      ? [owner[1], owner[2](owner[0].exec(store)![1] ?? '')]
      : isCheckpointStore(store)
        ? ['moments' as const, '']
        : ['other' as const, store];
    const key = `${kind} ${id}`;
    const thing = things.get(key) ?? { kind, id, size: 0 };
    thing.size += size;
    things.set(key, thing);
  }
  return [...things.values()];
}
