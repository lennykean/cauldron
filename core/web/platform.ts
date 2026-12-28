/**
 * What browsers and Node do differently for the engine. Everything else in this folder is the same
 * for both. machine/src/platform.ts does the same for the machine.
 *
 * `import { platform } from '#platform'` gets the right one: package.json maps that name to
 * platform-browser.ts or platform-node.ts.
 */

import type { Farewell } from '../../machine/src/farewell.ts';
import type { GitServers } from '../../machine/src/git-servers.ts';
import type { Folder } from '../../machine/src/images.ts';
import type { Port, WorkerHandle } from '../../machine/src/platform.ts';
import type { Side } from './presence.ts';
import type { SettingsStorage } from './stored-value.ts';

/** Read-only view of an engine folder for zero-startup probing (never creates folders or stores). */
export interface ProbeFolder {
  hasFile(name: string): Promise<boolean>;
  subFolder(name: string): Promise<Folder | null>;
}

/** How the last page that held a folder closed: cleanly after ready, cleanly while opening, or not cleanly. */
export type CloseNote = false | 'ready' | string[];

export interface Platform {
  /** Starts the worker that the engine runs in. */
  startWorker(): WorkerHandle;
  /** For the code of the worker: the connection to the thread that started it. */
  readonly parent: Port;
  /** Reads and compiles a wasm file. */
  compile(url: URL): Promise<WebAssembly.Module>;
  /** Reads the bytes when a checkpoint needs the identity of the compiled module. */
  readModule(url: URL): Promise<Uint8Array<ArrayBuffer>>;

  /**
   * Lets the browser keep what it makes of translated programs, for the next visit. Only a page can do that, and only
   * a browser has to be asked. `base` is where the files of the machine are.
   */
  keepMachineCode?(base: string): void;

  /** Calls `action` each time the user leaves the page, until the result is called. */
  whenHidden(action: () => void): () => void;

  /** Tells the machine when this page goes away, until the result is called. Only a browser needs it, see farewell.ts. */
  whenLeaving?(farewell: Farewell): () => void;

  /** How the last page that had this folder closed, or false if it ended without closing cleanly. */
  wasClosed(folder: string): CloseNote;
  /** Notes that somebody ends the engine now. Pass `opening` while opening so only that opening's own count is taken back. */
  noteClosed(folder: string, opening?: readonly string[]): void;
  /** Does the same when somebody closes this page, until the result is called. */
  noteClosing(folder: string, opening?: readonly string[]): () => void;

  /** Keeps others away from a folder until the result is called (and its returned promise settles, if async). */
  reserve(folder: string): Promise<() => void | Promise<void>>;
  /** Named stores in a folder. This only works in a worker. */
  openStorage(folder: string): Promise<SettingsStorage & { saveAgain?(): Promise<void>; begin?(): Promise<void> }>;
  /** The key for the person's logins in a folder. The first call makes one. */
  openKey(folder: string): Promise<CryptoKey>;
  /** After a browser has deleted it, although it is in use. */
  saveKeyAgain?(folder: string, key: CryptoKey): Promise<void>;
  /** The way to Git servers, to try a login. Pages without a server of their own do not have it. */
  openGitServers?(): Promise<GitServers>;
  /** A folder inside of another one, as machine/src/images.ts wants it. */
  subfolder(folder: string, name: string): Promise<Folder>;
  /** Opens `folder` read-only for pre-startup probing without creating it, or returns null if absent. */
  probeFolder(folder: string): Promise<ProbeFolder | null>;
  /** Writes or clears the explicit-stop marker file inside `folder` with strict error & removal checks. */
  markExplicitStop(folder: string, marker: string, stopped: boolean): Promise<void>;
  /** Keep this generation during cleanup after a files-only fallback. Never replace a pin. */
  keepCheckpoint(folder: string, generation: number): Promise<void>;

  /** Takes one side of a connection. The other side notices when the result is called, or when this page or thread is gone. */
  appear(connection: string, side: Side): Promise<() => void>;
  /** Whether somebody has taken this side. */
  isThere(connection: string, side: Side): Promise<boolean>;
  /** Calls `action` once when nobody has the other side any more. `port` is ours. */
  whenGone(connection: string, side: Side, port: MessagePort, action: () => void): void;
}
