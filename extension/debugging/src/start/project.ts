// F5 in a project that has no launch.json. editor/patches lets VS Code ask the debugger of this type then.

import * as vscode from 'vscode';
import type { RunningPrograms } from '../running/connect.ts';
import { findStarts, type Files, type Start } from './starts.ts';

export const PROJECT = 'cauldron';

const RUN_HERE = 'Run Something Else…';

/** What somebody has chosen in this project. For a file, it means the one that is open. */
interface Choice {
  kind: Start['kind'];
  label: string;
  from: string;
}

export class ProjectStarts implements vscode.DebugConfigurationProvider {
  readonly #state: vscode.Memento;
  /** As soon as there is a container. */
  running: RunningPrograms | undefined;

  constructor(state: vscode.Memento) {
    this.#state = state;
  }

  /**
   * `config` is empty, or only says `noDebug`. What this returns goes to the debugger for its type. F5 does nothing until
   * then, so this never waits for the answer to a message, which can stay in the list of notifications for ever.
   */
  async resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration | undefined> {
    const starts = await this.find(folder);
    if (!config.noDebug && (await this.#leadToService(starts))) return undefined;
    const start = await this.#choose(starts, this.#state.get<Choice>('start'));
    return start && { ...start.config, ...(config.noDebug && { noDebug: true }) };
  }

  /** The app often runs in a service, with all that it needs, and could not run here. Then the debugger goes there. */
  async #leadToService(starts: Start[]): Promise<boolean> {
    const document = vscode.window.activeTextEditor?.document;
    const folder = document && vscode.workspace.getWorkspaceFolder(document.uri);
    const app = folder && starts.find(({ kind, from }) => kind === 'app' && vscode.Uri.joinPath(folder.uri, from).path === document.uri.path);
    // Whoever has chosen something else before means that.
    if (!app || (this.#state.get<Choice>('start')?.kind ?? 'app') !== 'app') return false;
    const file = document.uri.path.split('/').at(-1);
    let service: string | undefined;
    try {
      service = await this.running?.leadTo(document.uri);
    } catch (error) {
      console.error('The debugger cannot go to the service', error);
      void vscode.window.showWarningMessage(`A service runs ${file} already, but the debugger does not get there: ${(error as Error).message}`, RUN_HERE).then((answer) => answer && this.ask());
      return true;
    }
    if (!service) return false;
    void vscode.window.showInformationMessage(`${service} runs ${file} already, so the debugger is there now. It stops where you click next to a line number.`, RUN_HERE).then((answer) => answer && this.ask());
    return true;
  }

  /** For a new launch.json. */
  async provideDebugConfigurations(folder: vscode.WorkspaceFolder | undefined): Promise<vscode.DebugConfiguration[]> {
    const root = folder?.uri.path ?? '';
    const short = (value: unknown): unknown => (typeof value === 'string' ? value.replace(root, '${workspaceFolder}') : Array.isArray(value) ? value.map(short) : value);
    return (await this.find(folder)).map(({ config }) => Object.fromEntries(Object.entries(config).map(([name, value]) => [name, short(value)])) as unknown as vscode.DebugConfiguration);
  }

  /** Asks again, also if there is a choice from the last time. */
  async ask(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const start = await this.#choose(await this.find(folder), undefined, true);
    if (start) await vscode.debug.startDebugging(folder, start.config);
  }

  async find(folder: vscode.WorkspaceFolder | undefined): Promise<Start[]> {
    if (!folder) return [];
    const document = vscode.window.activeTextEditor?.document;
    const open = document?.uri.scheme === 'file' ? { path: document.uri.path, text: document.getText() } : undefined;
    return findStarts({ root: folder.uri.path, files, open });
  }

  async #choose(starts: Start[], last: Choice | undefined, isAsked = false): Promise<Start | undefined> {
    const [first] = starts;
    if (!first) {
      void vscode.window
        .showInformationMessage('There is nothing here that Cauldron knows how to run. Open the file that you want to run, or describe it in a launch.json.', 'Create launch.json')
        .then((answer) => answer && vscode.commands.executeCommand('debug.addConfiguration'));
      return undefined;
    }
    const again = last && starts.find(({ kind, label, from }) => kind === last.kind && (kind === 'file' || (label === last.label && from === last.from)));
    if (!isAsked && (starts.length === 1 || first.kind === 'tests')) return first;
    if (again) return again;
    const picked = await vscode.window.showQuickPick(starts.map((start) => ({ label: start.label, description: start.from, start })), { title: 'What should run?', placeHolder: 'F5 runs the same again next time' });
    if (picked) {
      const { kind, label, from } = picked.start;
      await this.#state.update('start', { kind, label, from } satisfies Choice);
    }
    return picked?.start;
  }
}

/** The container's files, through the editor. So this also sees what is on the way there. */
const files: Files = {
  async read(path) {
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(path)));
    } catch {
      return undefined;
    }
  },
  async list(folder) {
    try {
      return (await vscode.workspace.fs.readDirectory(vscode.Uri.file(folder))).map(([name]) => name);
    } catch {
      return [];
    }
  },
};
