// A program in a terminal or a task that opens a page, such as `vite --open`. On a PC, that is the browser. A container has
// none, so its `xdg-open` asks here: see "The link to the editor" in cli/tools/README.md.

import * as vscode from 'vscode';
import type { Command } from '../../../cli/tools/editor-link.ts';

/** Returns its exit code. The window knows who has started the program, and asks the person if it has to. */
export async function openPage({ arguments: [address = ''], environment, errors }: Command): Promise<number> {
  // Files and other programs are for a desktop, which nobody has here.
  if (!/^https?:\/\/[^/]/i.test(address)) {
    errors(`xdg-open: ${address} is not the address of a page\n`);
    return 1;
  }
  // Without a terminal, it is not the page of what somebody debugs either.
  if (await vscode.commands.executeCommand<boolean>('_cauldron.openPage', address, environment.CAULDRON_TERMINAL ?? '')) return 0;
  errors('xdg-open: nobody wanted to open the page\n');
  return 1;
}
