// A container that somebody works in, for all extensions of the editor. ../api.ts describes it.

import * as vscode from 'vscode';
import { ApiError, type CauldronClient, type DockerClient } from '@cauldron/api-client';
import type { Environment, Program, SpawnOptions, TerminalOptions } from '../api.ts';
import type { Clients, Place, Surroundings } from '../place.ts';
import { startProgram } from './programs.ts';
import { HERE, shellOf } from '../terminals/addresses.ts';

export class OpenEnvironment implements Environment {
  readonly container: string;
  readonly name: string;
  readonly folder: string;
  readonly user: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string>>;
  readonly #docker: DockerClient;
  readonly #cauldron: CauldronClient;
  /** Whether it is the container of this window. */
  readonly #isHere: boolean;
  readonly #runAs: string | undefined;

  constructor({ docker, cauldron }: Clients, { name, folder }: Place, { container, user, runAs, home, env }: Surroundings, isHere = false) {
    this.#docker = docker;
    this.#cauldron = cauldron;
    this.#isHere = isHere;
    this.#runAs = runAs;
    this.container = container;
    this.name = name;
    this.folder = folder;
    this.user = user;
    this.home = home;
    this.env = env;
  }

  spawn(command: string, args: readonly string[] = [], { cwd = this.folder, env }: SpawnOptions = {}): Program {
    return startProgram(this.#docker, this.#cauldron, { container: this.container, command: [command, ...args], folder: cwd, env: { ...this.env, ...env }, user: this.#runAs });
  }

  async connect(port: number): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }> {
    try {
      return await this.#cauldron.connect(this.container, port);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ECONNREFUSED') throw Object.assign(new Error(`Nothing listens on port ${port} in ${this.name}`), { code: 'ECONNREFUSED' });
      throw error;
    }
  }

  openTerminal({ name, command, args = [], cwd = this.folder, env, isQuiet }: TerminalOptions): vscode.Terminal {
    const terminal = vscode.window.createTerminal({ name, shellPath: shellOf(this.#isHere ? HERE : this.container, command), shellArgs: [...args], cwd, env: { ...(!this.#isHere && this.env), ...env } });
    if (!isQuiet) terminal.show();
    return terminal;
  }
}
