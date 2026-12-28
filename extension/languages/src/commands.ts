// Commands that servers offer, for example behind "Organize Imports". VS Code takes each name only once, but there can be
// a server of the same kind in several containers.

import * as vscode from 'vscode';
import { ExecuteCommandRequest, type LanguageClient, type StaticFeature } from 'vscode-languageclient/browser';

interface Command {
  registration: vscode.Disposable;
  /** The one that somebody has used last comes last. */
  clients: LanguageClient[];
}

export class Commands {
  readonly #all = new Map<string, Command>();

  /** Takes the place of the client's own feature. */
  of(client: LanguageClient): StaticFeature {
    return {
      fillClientCapabilities: (capabilities) => {
        capabilities.workspace = { ...capabilities.workspace, executeCommand: { dynamicRegistration: false } };
      },
      initialize: ({ executeCommandProvider }) => {
        for (const name of executeCommandProvider?.commands ?? []) this.#add(name, client);
      },
      getState: () => ({ kind: 'static' }),
      clear: () => this.#remove(client),
    };
  }

  /** What somebody chooses in a file goes to the server that offered it. */
  isUsed(client: LanguageClient): void {
    for (const { clients } of this.#all.values()) {
      const at = clients.indexOf(client);
      if (at >= 0) clients.push(...clients.splice(at, 1));
    }
  }

  #add(name: string, client: LanguageClient): void {
    const known = this.#all.get(name);
    if (known) return void known.clients.push(client);
    const clients = [client];
    const run = (...args: unknown[]) => clients.at(-1)?.sendRequest(ExecuteCommandRequest.type, { command: name, arguments: args });
    this.#all.set(name, { clients, registration: vscode.commands.registerCommand(name, run) });
  }

  #remove(client: LanguageClient): void {
    for (const [name, { clients, registration }] of this.#all) {
      const at = clients.indexOf(client);
      if (at >= 0) clients.splice(at, 1);
      if (clients.length) continue;
      registration.dispose();
      this.#all.delete(name);
    }
  }
}
