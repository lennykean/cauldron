// Files in the browser whose names survive a power cut.
//
// `flush` makes the contents of a file safe, but not its name: browsers keep the names of all files in a database of
// their own, and write that to the disk when they like. Chrome lost files that were 27 s old and flushed. So a new
// store is an empty file from a stock, whose name has been safe for long. What it is called from then on stands in a
// log, before it gets the name. After a power cut, the start gives the names again that the browser has lost.
import { findPlace } from './images/files-in-memory.ts';
import { whenClosed } from './images/host-browser.ts';

/** The stock, the log, folders that are only there while `writeNames` works, and what nobody may lose. See `#repeat`. */
const SPARE = 'spare-';
export const LOG = 'names';
const FILLER = 'names-filler-';
const KEPT = 'names-kept-';

/** Ten containers with a volume each take about fifty files. */
const STOCK = 64;
/** With fewer, more are made in the background. */
const FEW = 40;
/** How long after a change the operating system has certainly written everything, even if `writeNames` did not work. */
const LONG_AGO = 60_000;

/** `writeNames` makes and removes so many folders with names of this length. */
const FILLERS = 4;
const FILLER_LENGTH = 1_000_000;

/** What a store was called before, and what after that. Without `to`, it was deleted. */
type Line = [from: string, to?: string];

interface Handle {
  getSize(): number;
  read(to: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** Browsers have this for their private file system. TypeScript does not know all of it. */
interface PrivateFile {
  getFile(): Promise<File>;
  move(name: string): Promise<void>;
  createSyncAccessHandle(): Promise<Handle>;
}

/** A folder that only `writeNames` needs. */
export const isFiller = (name: string) => name.startsWith(FILLER);

/** Files of this module, which are nobody's stores. */
export const isOfNames = (name: string) => name === LOG || isFiller(name) || [SPARE, KEPT].some((start) => name.startsWith(start));

const fileOf = async (top: FileSystemDirectoryHandle, name: string, create = false) =>
  (await top.getFileHandle(name, { create })) as unknown as PrivateFile;

const isMissing = (error: unknown) => (error as Error).name === 'NotFoundError';

async function isThere(top: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await top.getFileHandle(name);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** On a full disk, the browser cannot find that out. Then this takes it for a disk. */
const isInMemory = () => findPlace().then((place) => place === 'memory', () => false);

let writing: Promise<void> | null = null;
let next: Promise<void> | null = null;

/**
 * Makes the browser write the names of all files that exist now, in this and all other folders of the page. There is no
 * call for that. But the database of Chrome and Brave, LevelDB, writes a table and flushes it whenever it has taken 4 MB of
 * changes, and before the next table it waits for the last one. So 12 MB are enough, and take 0.15 to 0.5 s.
 */
export function writeNames(top: FileSystemDirectoryHandle): Promise<void> {
  // One that has begun already may be too late for the names of whoever asks now.
  if (writing) return (next ??= writing.catch(() => {}).then(() => ((next = null), writeNames(top))));
  writing = fill(top).finally(() => (writing = null));
  return writing;
}

async function fill(top: FileSystemDirectoryHandle): Promise<void> {
  // What is only in memory ends with the page in any case.
  if (await isInMemory()) return;
  // Several workers can do this at once.
  const own = FILLER + crypto.randomUUID();
  const folder = await top.getDirectoryHandle(own, { create: true });
  try {
    for (let i = 0; i < FILLERS; i++) {
      const name = String(i).padEnd(FILLER_LENGTH, 'x');
      await folder.getDirectoryHandle(name, { create: true });
      await folder.removeEntry(name);
    }
  } finally {
    await top.removeEntry(own, { recursive: true }).catch(() => {});
  }
}

export class SafeNames {
  readonly #top: FileSystemDirectoryHandle;
  readonly #log: Handle;
  /** Where the next line goes. */
  #end: number;
  #lastLine: number;
  readonly #spares: string[] = [];
  #nextSpare = 0;
  /** The names of the spares that were there at the start are certainly on the disk. */
  #isSafe = false;
  #filling: Promise<void> | null = null;
  /** When the log becomes empty. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Names change one after the other, so that a power cut leaves all of them until one moment, and none after it. */
  #turn: Promise<unknown> = Promise.resolve();

  /** Null if the page has only memory. Then everything ends with it. Or if there is no log yet, and no room for one. */
  static async open(top: FileSystemDirectoryHandle): Promise<SafeNames | null> {
    if (await isInMemory()) return null;
    if (!(await isThere(top, LOG))) {
      try {
        await fileOf(top, LOG, true);
      } catch (error) {
        console.warn(`A power cut could take new volumes and containers: ${(error as Error).message}`);
        return null;
      }
    }
    // From here on, a problem has to end the start: what the log brings back would be missing without a word.
    const file = await fileOf(top, LOG);
    const { lastModified } = await file.getFile();
    const names = new SafeNames(top, await whenClosed(() => file.createSyncAccessHandle()), lastModified);
    await names.#start();
    return names;
  }

  private constructor(top: FileSystemDirectoryHandle, log: Handle, lastLine: number) {
    this.#top = top;
    this.#log = log;
    this.#lastLine = lastLine;
    this.#end = 0;
  }

  /** After the browser has deleted all files. Nobody may use it after that. */
  async close(): Promise<void> {
    clearTimeout(this.#timer);
    // Otherwise closing it never returns: see deleted-files.ts.
    await fileOf(this.#top, LOG, true);
    this.#log.close();
  }

  async #start(): Promise<void> {
    const bytes = new Uint8Array(this.#log.getSize());
    this.#log.read(bytes, { at: 0 });
    const { lines, end } = parse(bytes);
    this.#end = end;
    await this.#repeat(lines);
    for (const name of await Array.fromAsync(this.#top.keys())) {
      // A power cut can leave them.
      if (isFiller(name)) await this.#top.removeEntry(name, { recursive: true }).catch(() => {});
      if (name.startsWith(SPARE)) this.#spares.push(name);
    }
    const numberOf = (name: string) => Number(name.slice(SPARE.length));
    this.#spares.sort((a, b) => numberOf(a) - numberOf(b));
    const newest = this.#spares.at(-1);
    if (newest) {
      this.#nextSpare = numberOf(newest) + 1;
      const { lastModified } = await (await fileOf(this.#top, newest)).getFile();
      this.#isSafe = Date.now() - lastModified > LONG_AGO;
    }
    if (!this.#isSafe || this.#spares.length < FEW) this.#fill();
    // Only so that the log does not get longer and longer. It would hold up everything else that a start does with files.
    else if (this.#end) {
      this.#timer = setTimeout(() => this.#fill(), LONG_AGO);
      // Tests in Node need not wait for it.
      (this.#timer as { unref?(): void }).unref?.();
    }
  }

  /** Makes a store with this name. When this returns, its name is safe. */
  async create(name: string): Promise<void> {
    if (!this.#isSafe || !this.#spares.length) await this.#fill();
    await this.#inTurn(async () => {
      if (await isThere(this.#top, name)) return;
      const spare = this.#spares.shift();
      if (!spare) {
        // Many at once were faster than the stock.
        await fileOf(this.#top, name, true);
        try {
          return await writeNames(this.#top);
        } catch (error) {
          await this.#top.removeEntry(name).catch(() => {});
          throw error;
        }
      }
      const before = this.#end;
      try {
        this.#write([spare, name]);
        this.#log.flush();
        const file = await fileOf(this.#top, spare);
        await whenClosed(() => file.move(name));
      } catch (error) {
        // With this line in it, the next start would take all later ones as something that has not happened.
        this.#log.truncate(before);
        this.#end = before;
        this.#spares.push(spare);
        throw error;
      }
    });
    if (this.#spares.length < FEW) this.#fill();
  }

  /** `act` gives a store another name. That is safe about a second later. Until then, a power cut can bring the old one back. */
  async rename(from: string, to: string, act: () => Promise<void>): Promise<void> {
    await this.#inTurn(async () => {
      await act();
      try {
        this.#write([from, to]);
        this.#log.flush();
      } catch {
        // It has its new name, and what follows does not need the log.
      }
    });
    writeNames(this.#top).catch((error) => console.warn(`A power cut could still undo the renaming of ${from}: ${error.message}`));
  }

  async delete(name: string, act: () => Promise<void>): Promise<void> {
    await this.#inTurn(async () => {
      await act();
      try {
        this.#write([name]);
      } catch {
        // A full disk. Deleting has to work there, and at worst a power cut brings the store back.
      }
    });
  }

  #inTurn<T>(act: () => Promise<T>): Promise<T> {
    const result = this.#turn.then(act);
    this.#turn = result.catch(() => {});
    return result;
  }

  #write(line: Line): void {
    const bytes = new TextEncoder().encode(`${JSON.stringify(line)}\n`);
    if (this.#log.write(bytes, { at: this.#end }) < bytes.length) {
      this.#log.truncate(this.#end);
      throw new DOMException('There is no room to note a name', 'QuotaExceededError');
    }
    this.#end += bytes.length;
    this.#lastLine = Date.now();
  }

  /** Makes new spares, and those that are there safe. */
  #fill(): Promise<void> {
    this.#filling ??= (async () => {
      const made: string[] = [];
      while (this.#spares.length + made.length < STOCK) {
        const name = SPARE + this.#nextSpare++;
        await fileOf(this.#top, name, true);
        made.push(name);
      }
      const end = this.#end;
      const isOld = Date.now() - this.#lastLine > LONG_AGO;
      await writeNames(this.#top);
      this.#spares.push(...made);
      this.#isSafe = true;
      if (isOld && end === this.#end) {
        this.#log.truncate(0);
        this.#end = 0;
      }
    })().finally(() => (this.#filling = null));
    // Whoever waits for it gets the error. Without anybody, the next one tries again.
    this.#filling.catch(() => {});
    return this.#filling;
  }

  /**
   * The browser has all names until one moment. The first spare that is still there although it was taken shows where that
   * was: nothing from there on has happened, so all of it happens again.
   */
  async #repeat(lines: Line[]): Promise<void> {
    const there = new Set(await Array.fromAsync(this.#top.keys()));
    const first = lines.findIndex(([from, to]) => to !== undefined && from.startsWith(SPARE) && there.has(from));
    if (first < 0) return;
    console.warn(`The browser had lost ${lines.length - first} changes of file names. They are made again`);
    const away = new Set(lines.slice(0, first).filter(([, to]) => to !== undefined).map(([from]) => from));
    for (const [from, to] of lines.slice(first)) {
      if (!there.has(from)) continue;
      if (to !== undefined && there.has(to)) {
        // It was deleted before, and the browser has lost that. If it got another name, it is still somebody's.
        if (away.has(to)) {
          const kept = `${KEPT}${Date.now()}-${to}`;
          console.warn(`${to} is still there under its old name. It is now ${kept}`);
          const file = await fileOf(this.#top, to);
          await whenClosed(() => file.move(kept));
        } else await whenClosed(() => this.#top.removeEntry(to));
      }
      if (to === undefined) await whenClosed(() => this.#top.removeEntry(from));
      else {
        const file = await fileOf(this.#top, from);
        await whenClosed(() => file.move(to));
        there.add(to);
      }
      there.delete(from);
    }
  }
}

/** All lines until the first that did not get to the disk as a whole. */
function parse(bytes: Uint8Array): { lines: Line[]; end: number } {
  const lines: Line[] = [];
  let end = 0;
  for (;;) {
    const length = bytes.subarray(end).indexOf(10);
    if (length < 0) return { lines, end };
    try {
      lines.push(JSON.parse(new TextDecoder().decode(bytes.subarray(end, end + length))));
    } catch {
      return { lines, end };
    }
    end += length + 1;
  }
}
