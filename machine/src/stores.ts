// What browsers and Node do differently for the files that the disk worker opens.
//
// `import { openFolder } from '#stores'` gets the right one, as with `#platform`.

import type { Folder } from './images/host.ts';
import type { FilesPlace } from './types.ts';

/** What the disk worker does with a store. One that can change is created if it is missing. */
export type Access = 'read' | 'change';

/** A store that is open. Everything here has happened when it returns. */
export interface OpenStore {
  size(): number;
  /** Fills in as much as there is. Returns the number of bytes. */
  read(to: Uint8Array, at: number): number;
  write(from: Uint8Array, at: number): void;
  resize(size: number): void;
  /** Returns when everything written so far is safe, also if the PC loses power. */
  flush(): void;
  close(): void;
  /**
   * Browsers count the room of a store that became shorter until somebody closes it. This closes it and
   * opens it again. Nobody may use it before this resolves. If it fails, the store can be used as before,
   * unless its other methods fail as well.
   */
  renew?(): Promise<void>;
}

/** What the browser, or the disk in Node, says about its room. In bytes. */
export interface Room {
  /** What all files take, with those that are in none of the stores. */
  used: number;
  /** The stores with their sizes, also while they are open. They are in `used`, and somebody has looked only once for both. */
  stores: [name: string, size: number][];
  /** How much of that is only the reserve. */
  reserve: number;
  /** How much more would fit. */
  free: number;
  isKept: boolean;
  isDiskFull: boolean;
  /** The browser has deleted all files. Stores that are open can still be used, and stay open until `saveAgain`. */
  isDeleted?: boolean;
  place: FilesPlace;
}

export interface StoreFolder {
  /** Browsers need a moment for this, so there it returns a promise. */
  open(name: string, access: Access): OpenStore | Promise<OpenStore>;
  /** It is no error if there is no such store. */
  delete(name: string): void | Promise<void>;
  /** Both stores must be closed. Only stores outside the history of moments may replace an existing target. */
  rename(from: string, to: string): void | Promise<void>;
  /** The names of all files in the folder. */
  list(): string[] | Promise<string[]>;
  /**
   * How much can be saved here. `isDiskFull` is false, because this cannot see that. In a browser, this goes through all
   * files of the page. That takes seconds if there are many, or if the PC is busy, so nobody may have to wait for it.
   */
  space(): Room | Promise<Room>;
  /**
   * Browsers do not say how full the disk is. They let files grow, and then refuse what is written into them. So this keeps
   * some room that is really taken. Returns false if the disk has not even that much. `room` is what `space` has said, and
   * `isDiskFull` what this has found out so far.
   */
  keepReserve?(room: number, isDiskFull: boolean): Promise<boolean>;
  /** Gives the reserve to whoever has something left to write. */
  releaseReserve?(): Promise<void>;
  /**
   * After `isDeleted`: writes all stores that are open to new files, and returns their names. Nobody may write in the
   * meantime. If there is no room for all of them, everything is as before.
   */
  saveAgain?(): Promise<string[]>;
}

export type OpenFolder = (folder: Folder) => StoreFolder | Promise<StoreFolder>;

/** What went wrong, with Linux's number for it. */
export class StoreError extends Error {
  readonly number: number;
  /** All other stores can still grow. */
  readonly isOnlyHere: boolean;

  constructor(number: number, message: string, isOnlyHere = false) {
    super(message);
    this.name = 'StoreError';
    this.number = number;
    this.isOnlyHere = isOnlyHere;
  }
}

export const ENOENT = 2;
export const EIO = 5;
export const EACCES = 13;
export const ENFILE = 23;
export const ENOSPC = 28;
