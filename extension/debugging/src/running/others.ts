// Programs in the languages of debuggers that somebody has installed. Nothing here knows a language: the debugger says in
// its package.json which ones it is for and how it gets into a program that runs, and a program that was built with
// debug information names the files that it was built from.

import * as vscode from 'vscode';
import type { MachineProcess } from '@cauldron/api-client';
import type { Environment } from '../../../container-tools/api.ts';
import { hasAll } from './search.ts';

/** From editor/overlay/src/vs/code/browser/chromeExtension/debuggers.ts. */
export interface InstalledDebugger {
  type: string;
  languages: string[];
  /** What launch.json would have for a program that runs. `id` is the name for the number of its process. */
  attach?: { id: string; config: Record<string, string | number | boolean> };
}

/** One that can get into a program of this language. */
export type Attacher = InstalledDebugger & Required<Pick<InstalledDebugger, 'attach'>>;

/**
 * Of the processes with these numbers, those that could be somebody's program: the number, what tells its file from
 * others and from an older one with the same name, and its path. A program that is traced has a debugger already, and
 * there can only be one. What came with the system or with Cauldron is nobody's project.
 */
const CANDIDATES = `for pid; do
  program=$(readlink "/proc/$pid/exe") || continue
  case $program in /bin/*|/sbin/*|/lib/*|/usr/*|/opt/cauldron/*|/run/cauldron/*) continue ;; esac
  grep -q '^TracerPid:[[:space:]]*0$' "/proc/$pid/status" || continue
  echo "$pid $(stat -Lc %d:%i:%s:%Y "/proc/$pid/exe") $program"
done`;

export class Others {
  readonly #environment: Environment;
  installed: readonly InstalledDebugger[] = [];
  /** If a program was built from a file. Reading one again would take as long as the first time. */
  readonly #known = new Map<string, boolean>();

  constructor(environment: Environment) {
    this.#environment = environment;
  }

  /** Who can get into programs of the language of this file. */
  async debuggerFor(file: vscode.Uri): Promise<Attacher | undefined> {
    if (!this.installed.some(({ attach }) => attach)) return undefined;
    const { languageId } = await vscode.workspace.openTextDocument(file);
    return this.installed.find((one): one is Attacher => one.attach !== undefined && one.languages.includes(languageId));
  }

  /** What was built from this file, and has no debugger. Only here, because the installed debugger runs here as well. */
  async builtFrom(path: string, processes: MachineProcess[]): Promise<{ pid: number; program: string }[]> {
    const { folder, container } = this.#environment;
    const own = processes.filter((process) => process.container === container && process.state !== 'zombie');
    if (!path.startsWith(`${folder}/`) || !own.length) return [];
    const lines = (await new Response(this.#read('sh', ['-c', CANDIDATES, 'sh', ...own.map(({ pid }) => String(pid))])).text()).split('\n').filter(Boolean);
    const found: { pid: number; program: string }[] = [];
    for (const line of lines) {
      const [pid = '', id = '', ...rest] = line.split(' ');
      const key = `${id} ${path}`;
      let isBuilt = this.#known.get(key);
      if (isBuilt === undefined) {
        // Some compilers write the whole path, and others the folder and the rest of it.
        isBuilt = await hasAll(this.#read('cat', [`/proc/${pid}/exe`]), [folder, path.slice(folder.length + 1)]);
        if (id) this.#known.set(key, isBuilt);
      }
      if (isBuilt) found.push({ pid: Number(pid), program: rest.join(' ') });
    }
    return found;
  }

  #read(command: string, args: string[]): ReadableStream<Uint8Array> {
    const { ended, stdout, stderr } = this.#environment.spawn(command, args, { cwd: '/' });
    // Without a shell in the image, there is nothing to read, and that is no error.
    void Promise.allSettled([ended, stderr.cancel()]);
    return stdout;
  }

  /** Resolves when the debugger is in the program. */
  async attach({ type, attach: { id, config } }: Attacher, pid: number, name: string, folder: vscode.WorkspaceFolder | undefined): Promise<void> {
    const isStarted = await vscode.debug.startDebugging(folder, { ...config, type, request: 'attach', name, [id]: pid, internalConsoleOptions: 'neverOpen' });
    if (!isStarted) throw new Error('its debugger did not start');
  }
}
