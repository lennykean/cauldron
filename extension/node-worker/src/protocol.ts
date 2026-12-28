// What the worker of a program and the thread that has started it say to each other.

import type { Seat } from '@cauldron/sync-files';

/** The first message. */
export interface ProgramStart {
  /** An absolute path in the container. */
  script: string;
  args: readonly string[];
  execArgv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  home: string;
  user: string;
  pid: number;
  /** Where it asks for files. */
  seat: Seat;
  /** For `shareNames` of node-api. */
  names?: SharedArrayBuffer;
  /** For everything after this message. */
  port: MessagePort;
}

/** Messages of the program are JSON, as between processes of Node: what JSON leaves out does not arrive. */
export type ToProgram =
  | { type: 'message'; json: string }
  /** Input. Null is the end. */
  | { type: 'input'; data: Uint8Array | null };

export type FromProgram =
  | { type: 'message'; json: string }
  | { type: 'output'; descriptor: 1 | 2; data: Uint8Array }
  | { type: 'exit'; code: number };
