// Fills in what a configuration in launch.json leaves out, as in VS Code.

import * as vscode from 'vscode';
import type { Environment } from '../../../container-tools/api.ts';
import type { RunningPrograms } from '../running/connect.ts';
import { readVariables } from '../variables.ts';
import { OWN } from './types.ts';

type Config = vscode.DebugConfiguration;

export class PythonConfigurations implements vscode.DebugConfigurationProvider {
  readonly #environment: Environment;
  readonly #running: RunningPrograms;

  constructor(environment: Environment, running: RunningPrograms) {
    this.#environment = environment;
    this.#running = running;
  }

  resolveDebugConfiguration(_folder: vscode.WorkspaceFolder | undefined, config: Config): Config {
    // VS Code looks for the debugger of the new type then.
    config = { ...config, type: OWN };
    if (config.request !== 'launch') return { justMyCode: true, ...config };
    // The debug console would cover the terminal with the output.
    const inTerminal = config.console !== 'internalConsole' && { internalConsoleOptions: 'neverOpen' };
    return { ...inTerminal, cwd: '${workspaceFolder}', envFile: '${workspaceFolder}/.env', console: 'integratedTerminal', justMyCode: true, showReturnValue: true, ...config };
  }

  async resolveDebugConfigurationWithSubstitutedVariables(folder: vscode.WorkspaceFolder | undefined, config: Config): Promise<Config> {
    if (config.request !== 'launch') return this.#attach(config);
    const { envFile, pythonPath, ...rest } = config;
    // Output comes at once, and not when Python has enough of it.
    const env = { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'UTF-8', ...(envFile && (await readVariables(envFile))), ...config.env };
    const python = config.python ?? pythonPath ?? (await this.findPython(folder?.uri.fsPath ?? config.cwd));
    return { ...framework(config), ...rest, env, python };
  }

  /** Finds the program behind the address, in whichever container it is, and its files. */
  async #attach({ host, port, ...config }: Config): Promise<Config> {
    // The two were not in `connect` once.
    const connect = { host: 'localhost', port, ...(host && { host }), ...config.connect };
    // What this extension or debugpy starts itself knows its container.
    if (config.container || config.subProcessId !== undefined || !connect.port) return { ...config, connect };
    const { address, services } = await this.#running.whoListens(String(connect.host), Number(connect.port));
    if (!address) throw new Error(`Nothing listens on port ${connect.port}, neither in ${[this.#environment.name, ...services].join(' nor in ')}. A program does with: python -m debugpy --listen 0.0.0.0:${connect.port}`);
    const { container, port: inside } = address;
    const pathMappings = config.pathMappings?.length ? config.pathMappings : container.roots.map(({ local, remote }) => ({ localRoot: local, remoteRoot: remote }));
    return { ...config, ...(container.service !== undefined && { container: container.id }), ...(pathMappings.length && { pathMappings }), connect: { ...connect, port: inside } };
  }

  /** The Python of the project: the one that somebody has chosen, or its virtual environment, or that of the container. */
  async findPython(folder: string): Promise<string> {
    const chosen = vscode.workspace.getConfiguration('python').get<string>('defaultInterpreterPath');
    if (chosen && chosen !== 'python') return chosen;
    const script = 'for python in .venv/bin/python venv/bin/python; do [ -x "$python" ] && echo "$PWD/$python" && exit; done; command -v python3 || command -v python';
    const { stdout } = this.#environment.spawn('sh', ['-c', script], { cwd: folder });
    const path = (await new Response(stdout).text()).trim();
    if (!path) throw new Error(`There is no Python in ${this.#environment.name}. Choose an image with Python for the dev container, or install it there.`);
    return path;
  }
}

/** Breakpoints in templates need to know what renders them. */
function framework({ module, program = '' }: Config): { django?: boolean; jinja?: boolean } {
  if (module === 'django' || /(^|\/)manage\.py$/.test(program)) return { django: true };
  if (['flask', 'fastapi', 'uvicorn'].includes(module)) return { jinja: true };
  return {};
}
