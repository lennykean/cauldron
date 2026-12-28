// What browsers and Node do differently. Everything else in this folder is the
// same for both.
//
// `import { platform } from '#platform'` gets the right one: package.json maps
// that name to platform-node.ts or platform-browser.ts.

import type { AddressRules } from './addresses.ts';
import type { GitServers } from './git-servers.ts';
import type { WebProxy } from './outside.ts';
import type { Place } from './tool-settings.ts';
import type { WayOut } from './way-out.ts';

/** One end of a connection to another thread. */
export interface Port {
  /** Objects in `transfer` move to the other side, instead of being copied. */
  post(message: unknown, transfer?: Transferable[]): void;
  /** Calls this for every message, also for those that are already there. A second one replaces it. */
  listen(handler: (message: any) => void): void;
  close(): void;
}

export interface WorkerHandle extends Port {
  /** Called when the worker breaks: nobody caught an error, or its script does not load. Then it is a `NotLoaded`. */
  onError(handler: (error: Error) => void): void;
  /** Ends the worker, whatever it does right now. A browser can take two seconds if it is in a loop. */
  terminate(): void;
}

export interface GitServersOptions {
  /** On a page: where its own server passes on what Git says. */
  way?: string;
  /** In Node: which private addresses can be reached. */
  rules?: AddressRules;
  /** In Node: other addresses for servers. For tests. */
  servers?: Record<string, string>;
}

export interface Platform {
  readonly name: 'node' | 'browser';

  /**
   * Where the files of the machine are: this folder in Node, `machine/dist` in a
   * browser. Workers are told by whoever starts them, because a bundler may have
   * moved the code.
   */
  readonly base: string;

  /** How large all memories of a page may be together, in bytes. Undefined if there is no limit. Only the kernel thread asks, at its start. */
  findMemoryLimit?(): number | undefined;

  /** Whether there is room for a memory of so many bytes. */
  canHave?(bytes: number): boolean;

  /**
   * Starts a worker with one of our scripts, by its name without the extension.
   * `name` is for the tools of developers.
   */
  startWorker(script: string, options?: { name?: string; base?: string }): WorkerHandle;

  /**
   * Fetches scripts of workers and other files that this thread only needs later. From then on, `startWorker`,
   * `compile` and `read` take them from memory, also in the workers that this thread starts. A page can be open for
   * days, and meanwhile its server can end, or have another version. A file of another version is an error, because
   * nobody knows how it goes together with what already runs. `files` are names as in machine/dist.
   */
  takeAlong(files: LateFile[], base?: string): void;

  /** For the code of a worker: the connection to the thread that started it. */
  readonly parent: Port;

  /**
   * Opens the way to real networks that the platform has by itself. A browser has none,
   * so there it takes cauldron-bridge.
   */
  openWayOut?(rules?: AddressRules): Promise<WayOut>;

  /** Scry, which fetches things through the browser. In Node, everything goes the direct way. */
  readonly scry?: {
    readonly place: Place;
    open(): Promise<WebProxy>;
    /** Loads its code, for the same reason as `takeAlong`. */
    takeAlong?(): Promise<unknown>;
  };

  /** The way to Git servers for logins. A page without a server of its own has none. */
  openGitServers?(options: GitServersOptions): Promise<GitServers>;

  /** Reads and compiles a wasm file. */
  compile(url: string): Promise<WebAssembly.Module>;
  /** Reads a file that belongs to the machine. */
  read(url: string): Promise<Uint8Array<ArrayBuffer>>;
  /** The address of a wasm file that another part of the project builds. */
  wasmFile(name: WasmFile, base?: string): string;
  /**
   * Makes the browser free the shared memories that this thread has dropped. It does not count them
   * when it decides whether to look for garbage, so by itself it keeps them for a long time. If the page is nearly full,
   * `isTight` has it do that without taking anything for a moment. That is slower.
   */
  freeMemories(isTight?: boolean): void;
  /** Milliseconds of CPU time that this thread has used. A browser does not say. */
  cpuTime?(): number;

  /**
   * Shows a line to the developer at once, even if this thread never returns to
   * its event loop: on stderr in Node, in the console of a browser.
   */
  log(text: string): void;
}

/** The script of a worker did not arrive, so nothing of it has run. Another try can work. */
export class NotLoaded extends Error {}

/** machine/build.ts makes each of these scripts so that it needs no other file. */
export type LateFile = 'program-worker.js' | 'files-worker.js' | 'translator.js' | 'images/worker.js' | `${WasmFile}.wasm`;

export type WasmFile = 'babayaga' | 'emulator' | 'emulator-96m' | 'emulator-1g' | 'emulator-3g' | 'translator' | 'images' | 'bridge-client';

/** Wraps a `MessagePort`, which is the same in browsers and in Node. */
export function wrapPort(port: MessagePort): Port {
  return {
    post: (message, transfer = []) => port.postMessage(message, transfer),
    listen: (handler) => {
      port.onmessage = ({ data }) => handler(data);
    },
    close: () => port.close(),
  };
}
