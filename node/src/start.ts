// What the script of worker.ts needs to start.

import type { ThreadStart } from './threads.ts';

export interface NodeStart {
  /**
   * Takes three ports for each program in the container: see extension/container-tools/door/door.ts. Without this and
   * `program`, there is no container. Node starts all the same, and every use of files, programs and the network fails
   * with ENXIO and a text that says why.
   */
  doors?: MessagePort;
  /** Instead of `doors`: a program that is there already, with what it has said so far. See starter.ts. */
  program?: { input: MessagePort; output: MessagePort; errors?: MessagePort; first?: Uint8Array<ArrayBuffer> };
  /** Gets the texts that programs write to the standard output and error that they have from here. */
  texts?: MessagePort;
  /** With the name of the program. Without them, they are those of the process. */
  args?: string[];
  /** `process.execPath`: what starts another Node, in the container and from here. */
  execPath: string;
  /** What Node gets in addition to what the container has. */
  env: Record<string, string>;
  /** Asks starter.ts for other threads, if that one runs already. */
  starter?: MessagePort;
  /** This is not the first thread of a Node. */
  thread?: ThreadStart;
  /** Becomes `process.parentPort`. */
  parent?: MessagePort;
}

/** Whoever has loaded this script starts Node with it, once. */
export type StartNode = (start: NodeStart) => void;
/** Writes many files with one call, once Node runs: see files.ts. Programs do not find it. */
export type StoreFiles = (files: readonly { path: string; data: Uint8Array; mode: number }[]) => boolean;
