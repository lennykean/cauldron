// Everything that takes room for this page, and what is lost without it.

/** The answer to `GET /cauldron/v1/kept`. All sizes are bytes on the disk. */
export interface Kept {
  things: KeptThing[];
  /** The layers of images and builds, each one once, however many things have it. */
  layers: KeptLayer[];
  /**
   * How long all files of the page are, measured at the same moment. It is more than the sum: there is a reserve for a
   * full disk, and files have places that are free. Null if nobody knows it.
   */
  total: number | null;
  /** What all of it needs, as `used` in `MachineSpace`, from the same moment. */
  used?: number | null;
}

export interface KeptLayer {
  digest: string;
  size: number;
}

export interface KeptThing {
  kind: KeptKind;
  /** A volume has its name here. Things that are there once have none. */
  id: string;
  /** What people call it. The step for something that a build has kept. */
  names: string[];
  /** The name of the project that it belongs to. */
  project: string | null;
  /** Without the layers. Null if nobody knows it. */
  size: number | null;
  /** The digests of those that it needs. A layer goes with the last thing that has it. */
  layers: string[];
  /** The IDs of the containers that need it, also of those that do not run. It cannot be removed before them. */
  neededBy: string[];
  /** Something uses it at this moment. */
  isBusy: boolean;
  /** Null if nobody has taken note of it. */
  lastUsed: number | null;
  /** Which container has used an image or a volume last, with the names from then. It can be gone. */
  lastUser: { container: string; image: string; project: string | null } | null;
  returns: Returns;
  /**
   * What tools keep to be faster the next time. It can be emptied at any time, also while a container uses it, and it
   * stays in the list then.
   */
  isCache?: boolean;
  /** It belongs to Cauldron itself, and people have no reason to remove it. */
  isOurs: boolean;
}

/**
 * `container` is what a container has changed in its files, `build` a step or a cache folder of a build,
 * `home` Cauldron's own home folder, `programs` what was translated for this browser, `engine` the list
 * of all things with the logs, and `other` what nobody can name.
 */
export type KeptKind = 'container' | 'image' | 'volume' | 'build' | 'home' | 'moments' | 'programs' | 'engine' | 'other';

/** How it comes back after somebody has removed it. `never` also means that nobody knows better. */
export type Returns = 'never' | 'pull' | 'build' | 'byItself';

/** How much room there is again without these things. A layer that something else has stays. */
export function freedWithout({ things, layers }: Kept, gone: ReadonlySet<KeptThing>): number {
  const staying = new Set(things.filter((thing) => !gone.has(thing)).flatMap((thing) => thing.layers));
  const going = new Set([...gone].flatMap((thing) => thing.layers));
  const own = [...gone].reduce((sum, { size }) => sum + (size ?? 0), 0);
  return layers.reduce((sum, { digest, size }) => (going.has(digest) && !staying.has(digest) ? sum + size : sum), own);
}
