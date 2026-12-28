// A disk of its own for a browser's profile, and what is left of it when the PC loses its power.
//
// The disk is a file on this Mac. macOS writes to it what it would write to a real disk, and keeps the rest in memory
// for a while. So a copy of this file has only what had reached the disk at that moment. `cp -c` copies all of it at once.
//
// This cannot show what a disk loses that says "written" too early. What a program has flushed with F_BARRIERFSYNC
// counts as written here, although a real disk may still have it in its own memory.
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** Without a format of its own: byte 0 of the file is byte 0 of the disk. The file only takes what is in it. */
const RAW = ['-imagekey', 'diskimage-class=CRawDiskImage'];

export class PowerDisk {
  /** Where its files are. */
  readonly folder: string;
  readonly #file: string;
  readonly #copy: string;

  /** `size` is in bytes. */
  constructor(place: string, size = 6 * 2 ** 30) {
    if (process.platform !== 'darwin') throw new Error('A power cut can only be tried on a Mac');
    this.folder = join(place, 'disk');
    this.#file = join(place, 'disk.img');
    this.#copy = join(place, 'cut.img');
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(this.#file, '');
    truncateSync(this.#file, size);
    const attached = execFileSync('hdiutil', ['attach', this.#file, '-nomount', ...RAW], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const device = /\/dev\/disk\d+/.exec(attached)![0];
    try {
      execFileSync('/sbin/newfs_apfs', ['-v', 'Power', device], { stdio: 'ignore' });
    } finally {
      execFileSync('hdiutil', ['detach', device], { stdio: 'ignore' });
    }
    this.#attach();
  }

  /** Remembers what is on the disk now. Nobody may write to it in the meantime who thinks that it stays. */
  cut(): void {
    rmSync(this.#copy, { force: true });
    execFileSync('cp', ['-c', this.#file, this.#copy]);
  }

  /** The PC starts again, with what was on the disk at the last `cut`. All programs that use it must have ended. */
  start(): void {
    this.#detach();
    renameSync(this.#copy, this.#file);
    this.#attach();
  }

  /** Something else takes all the room but this much, in bytes. */
  fill(left: number): void {
    const piece = Buffer.alloc(1 << 20, 0xca);
    const file = openSync(join(this.folder, 'others'), 'a');
    try {
      for (let room = this.room() - left; room > 0; room -= piece.length) writeSync(file, piece);
    } catch (error) {
      // macOS keeps the last 23 MB or so for itself.
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error;
    } finally {
      closeSync(file);
    }
  }

  /**
   * The same, but as it really is after a while: macOS only takes the room for a file when it is flushed, and a browser
   * that has just started still writes tens of MB to its cache. Returns how much is left, in bytes.
   */
  async settle(left: number): Promise<number> {
    const others = join(this.folder, 'others');
    let calm = 0;
    for (let i = 0; i < 90 && calm < 3; i++) {
      execFileSync('sync');
      const missing = left - this.room();
      calm = Math.abs(missing) < 5e6 ? calm + 1 : 0;
      if (missing <= -5e6) this.fill(left);
      if (missing >= 5e6) truncateSync(others, Math.max(0, statSync(others).size - missing));
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (calm < 3) throw new Error('The disk does not come to rest');
    return this.room();
  }

  /** That is gone again. */
  empty(): void {
    rmSync(join(this.folder, 'others'), { force: true });
  }

  /** What macOS says is free, in bytes. */
  room(): number {
    const { bavail, bsize } = statfsSync(this.folder);
    return bavail * bsize;
  }

  close(): void {
    this.#detach();
  }

  #attach(): void {
    execFileSync('hdiutil', ['attach', this.#file, '-nobrowse', '-mountpoint', this.folder, ...RAW], { stdio: 'ignore' });
  }

  #detach(): void {
    // Everything on it is about to be replaced or deleted.
    execFileSync('hdiutil', ['detach', this.folder, '-force'], { stdio: 'ignore' });
  }
}
