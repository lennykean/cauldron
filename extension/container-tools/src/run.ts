// What a project runs by itself, such as `npm run dev`: `run` in the file `.cauldron`. Each has a terminal of its own.

import * as vscode from 'vscode';
import type { Environment } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import type { Clients } from '../place.ts';
import { failureOf, type RunResult } from '../terminals/start.ts';
import { showError, withoutLinks } from './messages.ts';
import type { OpenEnvironment } from './environment.ts';

type Command = Environment['start'][number];

/** An explicit retry from Preview opens in front. Only the automatic start reserves a result. */
export function openStartTerminal(environment: OpenEnvironment, command: Command, id?: string): vscode.Terminal {
  return environment.openTerminal({
    name: nameOf(command), command: '/bin/sh', args: ['-c', withShell(textOf(command))],
    ...(id !== undefined && { env: { CAULDRON_RUN_REQUEST: id }, isQuiet: true }),
  });
}

/** Runs each command once per start of the project. A click retries just the one that failed. */
export async function runWhenReady({ cauldron, gone }: Clients, environment: OpenEnvironment): Promise<void> {
  const running = new Map<string, vscode.Terminal>();
  const name = environment.name;
  while (!gone?.aborted) {
    try {
      for await (const projects of untilTheEngineEnds(await cauldron.environments.followList({ signal: gone }))) {
        const project = projects.find((one) => one.name === name);
        if (!project?.start.length || project.used === null || project.off) continue;
        // After a rebuild, the extensions are about to restart in the new container. Leave the claim to them.
        if (project.container !== environment.container) continue;
        // Another window can have the same project, and VS Code can start its extensions again.
        if (!(await claim(project))) continue;
        for (const command of project.start) {
          void start(command, project).catch((error) => showError(`${textOf(command)} in ${name}: ${messageOf(error)}`));
        }
      }
      return;
    } catch (error) {
      if (gone?.aborted) return;
      const why = withoutLinks(`Could not check the start commands of ${name}. ${messageOf(error)}`);
      if (!(await vscode.window.showErrorMessage(why, 'Try Again'))) return;
    }
  }

  async function claim(project: Environment): Promise<boolean> {
    try {
      return await vscode.commands.executeCommand<boolean>('_cauldron.claim', `what ${name} runs since ${project.used}`);
    } catch (error) {
      throw new Error(`Could not reserve ${project.start.map(textOf).join(', ')}. ${messageOf(error)}`, { cause: error });
    }
  }

  async function start(command: Command, project: Environment): Promise<void> {
    const text = textOf(command);
    const title = nameOf(command);
    // Its program has ended together with the container. Closing the old terminal can fail independently.
    try {
      running.get(title)?.dispose();
    } catch (error) {
      showError(`Could not close the old terminal for ${title} in ${name}. ${messageOf(error)}`);
    }
    while (!gone?.aborted) {
      const problem = await run(text, (id) => {
        const terminal = openStartTerminal(environment, command, id);
        // A person may be using the previous shell already. A retry gets its own terminal.
        running.set(title, terminal);
        return terminal;
      }).catch((error) => ({ reason: messageOf(error), lines: '' }));
      if (!problem || gone?.aborted) return;
      if (problem !== 'again' && !(await vscode.window.showErrorMessage(withoutLinks(failureOf(text, name, problem)), 'Run Again'))) return;
      // A notification can stay open after a stop, restart or change to the project.
      const now = (await cauldron.environments.list()).find((one) => one.name === name);
      if (!now || now.off || now.container !== project.container || now.used !== project.used ||
          !now.start.some((one) => nameOf(one) === title && textOf(one) === text)) {
        showError(`Did not run “${text}” again. ${name} has stopped or changed.`);
        return;
      }
    }
  }
}

/** When there is another engine, VS Code starts its extensions again. That is no failure, a list that never came is one. */
async function* untilTheEngineEnds<T>(lists: ReadableStream<T>): AsyncGenerator<T> {
  let hasCome = false;
  try {
    for await (const list of lists) {
      hasCome = true;
      yield list;
    }
  } catch (error) {
    if (!hasCome) throw error;
    console.error('The list of projects has ended', error);
  }
}

/** Only the page owns the terminal. Ask for the first program's result before it becomes a shell. */
async function run(text: string, open: (id: string) => vscode.Terminal): Promise<RunResult> {
  const id = await vscode.commands.executeCommand<string>('_cauldron.prepareRun', text);
  const cancel = () => vscode.commands.executeCommand('_cauldron.runResult', id, false);
  let terminal: vscode.Terminal;
  try {
    terminal = open(id);
  } catch (error) {
    await cancel();
    throw error;
  }
  // Closing the tab before VS Code asks the page to start the terminal leaves no process to answer us.
  const closed = Promise.withResolvers<void>();
  const events = vscode.window.onDidCloseTerminal((one) => { if (one === terminal) closed.resolve(); });
  try {
    const result = vscode.commands.executeCommand<RunResult>('_cauldron.runResult', id, true);
    if (terminal.exitStatus) closed.resolve();
    const problem = await Promise.race([result, closed.promise]);
    if (problem !== undefined) return problem;
    // Release an unopened request. If the page had already taken it, a failure may still be on its way.
    await cancel();
    return await result;
  } finally {
    events.dispose();
  }
}

const textOf = ({ command }: Command): string => (typeof command === 'string' ? command : command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' '));
const nameOf = (command: Command): string => command.name ?? (typeof command.command === 'string' ? command.command : command.command.join(' '));

/** After Ctrl-C, a shell is there to start it again. */
const withShell = (command: string): string => `trap : INT\n${command}\ntrap - INT\n[ -x /bin/bash ] && exec /bin/bash\nexec /bin/sh`;
