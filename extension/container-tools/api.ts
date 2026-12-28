// What the container tools offer to other built-in extensions, such as Git and the debuggers. Only types: an
// extension that imports this file gets nothing in its script.
//
//   const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')!.activate();
//   const environment = await tools.environment;
//
// README.md has examples.

import type * as vscode from 'vscode';
import type { Connection, DockerClient } from '@cauldron/api-client';

export interface ContainerTools {
  /**
   * The container that this window works in. It resolves when the container runs, and with nothing if the window
   * is in no container. While an extension runs, it never becomes another one: VS Code starts its extensions
   * again for that.
   *
   * `file:` addresses are the files of this container, all of them and not only those of the project. They work
   * before it runs.
   */
  readonly environment: Promise<Environment | undefined>;
  /** Any other container that runs, by its ID or name. */
  open(container: string): Promise<Environment>;
  readonly docker: DockerClient;
  /** The way to the engine, for requests that `docker` does not have. */
  readonly connection: Connection;
}

/** A container that somebody works in. */
export interface Environment {
  /** The ID. */
  readonly container: string;
  readonly name: string;
  /** Where the project is: `/workspaces/shop`. */
  readonly folder: string;
  /** Who runs the programs. */
  readonly user: string;
  readonly home: string;
  /** What each program there has, if nobody says something else. */
  readonly env: Readonly<Record<string, string>>;
  /** Returns at once. If the program cannot start, `ended` says why. */
  spawn(command: string, args?: readonly string[], options?: SpawnOptions): Program;
  /** Connects to a program that listens on this port in the container, also if it only listens on 127.0.0.1. Rejects with `ECONNREFUSED` if nobody does. */
  connect(port: number): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
  /** For what somebody has to see. Without a command, it is a shell. */
  openTerminal(options: TerminalOptions): vscode.Terminal;
}

export interface SpawnOptions {
  /** Otherwise the folder of the project. */
  cwd?: string;
  /** Added to `Environment.env`. Something undefined is left out. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface TerminalOptions extends SpawnOptions {
  /** On its tab. */
  name: string;
  command?: string;
  args?: readonly string[];
  /** It is in the list of terminals, and the one that people look at stays in front. */
  isQuiet?: boolean;
}

/** Bytes, and no text. Whoever starts a program reads both outputs: it waits when 1 MB of one is left. */
export interface Program {
  /** Closing it ends the input. */
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /**
   * Resolves after the last output. As in Node, it rejects with `code: 'ENOENT'` or `'EACCES'` if the program
   * could not start.
   */
  readonly ended: Promise<Ending>;
  /** The number that the container knows it by, to find what it has started. Rejects as `ended` if it could not start. */
  readonly pid: Promise<number>;
  /** Without a name, SIGTERM. */
  kill(signal?: string): void;
}

export interface Ending {
  /** Null if a signal from `kill` has ended it. If another one has, it is 128 and the signal's number, as in a shell. */
  code: number | null;
  signal: string | null;
}
