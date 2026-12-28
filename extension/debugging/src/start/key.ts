// F5 with a program that runs already.
//
// VS Code starts nothing with F5 while any session is open. Here, a click next to a line number opens one, and it can
// be that of a server that nobody has thought of. So F5 also starts something as long as all sessions have only been
// connected. If a program stands still, F5 lets it go on, as always. The key itself is in manifest.ts.

import * as vscode from 'vscode';

/** Milliseconds after a stop. Somebody who goes from stop to stop with F5 does not want to start anything. */
const PAUSE = 1000;

/** The session that somebody has started, and not one of those that it has opened itself. */
const firstOf = (session: vscode.DebugSession): vscode.DebugSession => (session.parentSession ? firstOf(session.parentSession) : session);

const isConnected = (session: vscode.DebugSession): boolean => firstOf(session).configuration.request === 'attach';

/** Tells the key what there is. */
export class StartKey implements vscode.Disposable {
  readonly #open = new Set<vscode.DebugSession>();
  /** How many programs a click is connecting now. */
  #connecting = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #subscriptions: vscode.Disposable[];

  constructor() {
    this.#subscriptions = [
      vscode.debug.onDidStartDebugSession((session) => { this.#open.add(session); this.#tell(); }),
      vscode.debug.onDidTerminateDebugSession((session) => { this.#open.delete(session); this.#tell(); }),
      // It changes when a program stops, and when it goes on.
      vscode.debug.onDidChangeActiveStackItem(() => this.#wait()),
    ];
  }

  dispose(): void {
    clearTimeout(this.#timer);
    for (const one of this.#subscriptions) one.dispose();
  }

  /** For what a click connects. VS Code has no session for it yet, but F5 would already do nothing. */
  async whileConnecting<T>(work: () => Promise<T>): Promise<T> {
    this.#connecting++;
    this.#tell();
    try {
      return await work();
    } finally {
      this.#connecting--;
      this.#tell();
    }
  }

  #wait(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#tell();
    }, PAUSE);
    this.#tell();
  }

  #tell(): void {
    const isFree = !this.#timer && [...this.#open].every(isConnected);
    void vscode.commands.executeCommand('setContext', 'cauldron.debugging.onlyConnected', isFree && this.#open.size > 0);
    void vscode.commands.executeCommand('setContext', 'cauldron.debugging.connecting', isFree && this.#connecting > 0);
  }
}
