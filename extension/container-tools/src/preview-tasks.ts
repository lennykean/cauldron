// Preview can reopen the task picker or repeat a single configured project start.
import * as vscode from 'vscode';
import type { Action } from '../../../desktop/src/protocol.ts';
import type { Clients } from '../place.ts';
import type { Here } from './commands.ts';
import { randomText } from './random.ts';
import { openStartTerminal } from './run.ts';

export type PreviewContext = Clients & Pick<Here, 'environment'>;

/** A view only gets a key for the command it saw. Resolve the project again on every click. */
export function previewTasks({ environment, cauldron, docker }: PreviewContext) {
  let latest = 0;
  let offered: { key: string; used: number; text: string } | undefined;

  async function current(container: string | undefined) {
    const here = await environment;
    if (here.container !== container) return;
    const [projects, details] = await Promise.all([cauldron.environments.list(), docker.containers.inspect(container)]);
    const project = projects.find((one) => one.name === here.name && one.container === container);
    if (!project || project.off || project.state !== 'running' || project.folder !== here.folder ||
        details.Id !== container || details.State.Status !== 'running') return;
    // The picker belongs to the whole workspace. No other roots can be in it.
    const folders = vscode.workspace.workspaceFolders;
    const root = folders?.[0]?.uri;
    if (!vscode.workspace.isTrusted || folders?.length !== 1 || root?.scheme !== 'file' || root.authority || root.path !== here.folder) return;

    // The image configuration can predate the current startup command.
    const start = project.start[0];
    const command = start?.from === '.cauldron' && project.used !== null && !details.Config.Labels?.['devcontainer.metadata']
      && project.start.length === 1 && typeof start.command === 'string' && start.command.trim() ? start : undefined;
    return { here, command, used: project.used };
  }

  return {
    async offer(container: string) {
      const request = ++latest;
      const active = await current(container);
      if (!active || request !== latest) return;
      const { command, used } = active;
      if (!command || used === null) return {};
      offered = { key: randomText(), used, text: JSON.stringify(command) };
      return { startup: offered.key };
    },
    async run(action: Extract<Action, { action: 'task' | 'terminal' }>) {
      const active = await current(action.container);
      if (!active) throw new Error('Environment unavailable.');
      if (action.action === 'terminal') {
        // The project profile supplies its shell, user and variables. A generic container exec does not.
        active.here.openTerminal({ name: active.here.name });
        return;
      }
      if (action.startup === undefined) {
        // The Run Task command can skip the picker for a single task. Task Quick Access always waits for a selection.
        await vscode.commands.executeCommand('workbench.action.quickOpen', 'task ');
        return;
      }
      const { command, used, here } = active;
      if (!command || !offered || action.startup !== offered.key || used !== offered.used || JSON.stringify(command) !== offered.text) {
        throw new Error('Startup task changed.');
      }
      openStartTerminal(here, command);
    },
  };
}
