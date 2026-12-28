import * as vscode from 'vscode';
import { messageOf } from '@cauldron/shared';
import { OWN, shellOf } from '../terminals/addresses.ts';
import type { Bridge } from './bridge.ts';
import { showError, showInfo } from './messages.ts';
import type { EditorAction } from './view-host.ts';

/** They ask the user first. */
const removeCommands = {
  container: 'cauldron.removeContainer',
  image: 'cauldron.removeImage',
  volume: 'cauldron.removeVolume',
  network: 'cauldron.removeNetwork',
  environment: 'cauldron.removeEnvironment',
};

/** How long opening one thing can hold up the next. Files come from the engine, and it can be busy. */
const PATIENCE = 5000;
let opened: Promise<unknown> = Promise.resolve();

/** Opens a tab of the browser. */
export async function browse(address: string): Promise<void> {
  // VS Code would run a `javascript:` address in its own page.
  if (!/^https?:$/.test(URL.parse(address)?.protocol ?? '')) throw new Error(`${address} is not a web address`);
  // A `Uri` would change the address: `?a=b` becomes `?a%3Db`. VS Code also takes text, but does not say so.
  await vscode.env.openExternal(address as unknown as vscode.Uri);
}

/** In Cauldron's own terminal, which has `cauldron` and `docker`, and which stays when the command has ended. */
function runInTerminal(command: string): void {
  const terminal = vscode.window.createTerminal({ shellPath: shellOf(OWN) });
  terminal.show();
  terminal.sendText(command, true);
}

/**
 * A view can ask for a folder, a file and a tab next to it at once, and they open in that order. The rest does
 * not wait, because some of it asks the user.
 */
export function perform(action: EditorAction, bridge: Bridge): Promise<void> {
  if (action.action !== 'open' && action.action !== 'files') return act(action, bridge);
  const done = opened.then(() => act(action, bridge));
  opened = Promise.race([done, new Promise((resolve) => setTimeout(resolve, PATIENCE))]);
  return done;
}

async function act(action: EditorAction, bridge: Bridge): Promise<void> {
  try {
    switch (action.action) {
      case 'open':
        // If the whole window is in the back, nobody types in it, and the new tab is where they go on.
        await vscode.commands.executeCommand('cauldron.show', { view: action.view, params: action.params }, { beside: action.beside, keepsFocus: action.keepsFocus && vscode.window.state.focused });
        break;
      case 'work':
        await vscode.commands.executeCommand('cauldron.openEnvironment', { environment: action.environment, container: action.container, apart: action.apart });
        break;
      case 'terminal':
        if (action.container) await vscode.commands.executeCommand('cauldron.openTerminal', action.container, { attach: action.attach, command: action.command, name: action.name });
        else await vscode.commands.executeCommand('cauldron.newTerminal');
        break;
      case 'files':
        await vscode.commands.executeCommand('cauldron.openFiles', action);
        break;
      case 'rename':
        await vscode.commands.executeCommand('cauldron.renameEnvironment', action.environment);
        break;
      case 'remove':
        await vscode.commands.executeCommand(removeCommands[action.kind], action.id);
        break;
      case 'bridge':
        // Not a command: other extensions can run those, and whoever chooses the address gets what containers send.
        await (action.on ? bridge.turnOn(action) : bridge.turnOff());
        break;
      case 'extensions':
        await vscode.commands.executeCommand('_editor.showExtensions', action.ids);
        break;
      case 'browse':
        await browse(action.address);
        break;
      case 'logins':
        // The dialog says itself what goes wrong, and ends when somebody closes it.
        await vscode.commands.executeCommand('_cauldron.manageLogins', action);
        break;
      case 'save-everything':
        await vscode.commands.executeCommand('cauldron.saveEverything');
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(action.text);
        break;
      case 'type':
        // Only what somebody has started in a view runs. A command for this would also be there for other extensions.
        if (action.runs) runInTerminal(action.command);
        else await vscode.commands.executeCommand('cauldron.typeInTerminal', action.command);
        break;
      case 'notify':
        (action.kind === 'error' ? showError : showInfo)(action.text);
        break;
    }
  } catch (error) {
    showError(messageOf(error));
  }
}
