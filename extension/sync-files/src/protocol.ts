// How a thread asks for files and waits for the answer.
//
// A thread that waits receives no messages. So its questions go out as messages, and the answers come through
// memory that both threads share.

import type { Pack } from './packs.ts';

export type EntryType = 'file' | 'directory' | 'symlink' | 'other';

/** What a folder says about something in it. */
export interface Entry {
  name: string;
  type: EntryType;
  size: number;
  /** The permissions, for example 0o644. */
  mode: number;
  user: number;
  group: number;
  /** Milliseconds since 1970. */
  modified: number;
  /** Inode number, when known. Changes when a file is replaced by a new one. */
  ino?: number;
  /** Where a symlink leads. */
  target?: string;
}

export type Question =
  | { ask: 'list'; path: string }
  | { ask: 'read'; path: string }
  | { ask: 'write'; path: string; data: Uint8Array }
  | { ask: 'createFolder'; path: string }
  | { ask: 'move'; path: string; to: string }
  | { ask: 'remove'; path: string }
  /** Which folders have changed since the news had this number: their paths, or null if it can be all. */
  | { ask: 'news'; since: number }
  /** The last answer from this byte on. It did not fit into the memory. */
  | { ask: 'rest'; from: number };

/** What the worker needs to begin. */
export interface Start {
  /** A port to the engine. */
  engine: MessagePort;
  container: string;
  /** One number, which goes up whenever something in the container has changed. */
  news: SharedArrayBuffer;
  packs?: readonly Pack[];
}

/** The place of one thread that asks. Each needs its own. */
export interface Seat {
  questions: MessagePort;
  answers: SharedArrayBuffer;
  news: SharedArrayBuffer;
}

/** Questions have numbers, so that nobody takes a late answer for another one. */
export type Numbered = Question & { number: number };

/** The numbers at the beginning of the answers. */
export const STATE = 0;
export const LENGTH = 1;
/** The number of the question that the thread waits for. */
export const ASKED = 2;
/** Where the bytes of an answer begin. */
export const HEADER = 16;

export const NOTHING_YET = 0;
export const ANSWERED = 1;
/** The bytes are JSON with `code`, `path` and `message`. */
export const FAILED = 2;
