// The web version of VS Code only knows debug adapters that are objects in its extension host. js-debug listens on a
// socket for each session instead. Both are in the page here, so an object can pass on the messages.

import * as vscode from 'vscode';
import { createConnection, type Socket } from '@cauldron/node-api';
import { decodeDap, encodeDap } from '@cauldron/debugging/dap-stream';

/** The parts of the debug adapter protocol that matter here. */
interface Message extends vscode.DebugProtocolMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  arguments?: unknown;
}

export interface RunInTerminal {
  title?: string;
  cwd: string;
  args: string[];
  env?: Record<string, string | null>;
}

export class SocketAdapter implements vscode.DebugAdapter {
  readonly #messages = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.#messages.event;
  readonly #socket: Socket;
  readonly #runInTerminal: (request: RunInTerminal) => Promise<number>;

  /** `runInTerminal` returns the number of the process. */
  constructor(path: string, runInTerminal: (request: RunInTerminal) => Promise<number>) {
    this.#runInTerminal = runInTerminal;
    this.#socket = createConnection(path);
    this.#socket.on('data', decodeDap<Message>((message) => this.#receive(message)));
    this.#socket.on('error', (error: Error) => console.error(error));
  }

  #receive(message: Message): void {
    // VS Code cannot do this on a web page: it has no server that could start programs.
    if (message.type === 'request' && message.command === 'runInTerminal') void this.#openTerminal(message);
    else this.#messages.fire(message);
  }

  async #openTerminal({ seq: request_seq, command, arguments: request }: Message): Promise<void> {
    const response = { type: 'response', seq: 0, request_seq, command };
    try {
      this.handleMessage({ ...response, success: true, body: { processId: await this.#runInTerminal(request as RunInTerminal) } });
    } catch (error) {
      this.handleMessage({ ...response, success: false, message: String(error) });
      // js-debug waits for the program without a word.
      this.#messages.fire({ type: 'event', event: 'output', body: { category: 'stderr', output: `The terminal did not open: ${(error as Error).message}\n` } });
      this.#messages.fire({ type: 'event', event: 'terminated', body: {} });
    }
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    this.#socket.write(encodeDap(message));
  }

  dispose(): void {
    this.#socket.end();
    this.#messages.dispose();
  }
}
