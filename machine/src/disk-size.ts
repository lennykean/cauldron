// Only an explicit limit persists. The disk worker measures the host again on each visit.
const OLD_DEFAULT = 60e9;

/** Old automatic sizes had no marker, including an explicit choice of exactly 60 GB. */
export function readSize(text: string | null): number | null {
  try {
    const { size, raisedFrom, configured } = JSON.parse(text ?? 'null');
    if (!Number.isFinite(size) || size <= 0) return null;
    if (!configured && (size === OLD_DEFAULT || raisedFrom === OLD_DEFAULT)) return null;
    return size;
  } catch {
    return null;
  }
}

/**
 * How much is in use in the files of containers and volumes. The kernel only counts those that are open, and the others
 * are longer than that if somebody has deleted something. So this remembers it, also between visits.
 */
export class FilesInUse {
  #files: Map<string, { length: number; used: number }>;

  constructor(text: string | null) {
    try {
      this.#files = new Map(JSON.parse(text ?? '[]') as [string, { length: number; used: number }][]);
    } catch {
      this.#files = new Map();
    }
  }

  /** Returns whether it is worth saving. */
  note(name: string, length: number, used: number): boolean {
    const before = this.#files.get(name);
    this.#files.set(name, { length, used: Math.min(used, length) });
    return !before || Math.abs(before.used - used) + Math.abs(before.length - length) >= WORTH_NOTING;
  }

  /** The bytes in a file that nobody uses. If it is not as long as it was, nobody knows, and all of it counts. */
  freeIn(name: string, length: number): number {
    const file = this.#files.get(name);
    return file?.length === length ? length - file.used : 0;
  }

  keepOnly(names: ReadonlySet<string>): void {
    for (const name of this.#files.keys()) if (!names.has(name)) this.#files.delete(name);
  }

  toString(): string {
    return JSON.stringify([...this.#files]);
  }
}

const WORTH_NOTING = 4 << 20;
