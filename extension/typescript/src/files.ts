// Starts the worker that reads the container's files for this extension and its servers.

import type * as vscode from 'vscode';
import { SyncFiles, type Pack, type Seat, type Start } from '@cauldron/sync-files';

/** What an answer can have at once. Larger files come in pieces. */
const ANSWER = 1 << 20;

export interface OpenFiles {
  /** For this thread. It stands still for each question, usually for about a millisecond. */
  files: SyncFiles;
  /** For another worker. */
  seat(): Seat;
}

export async function openFiles(context: vscode.ExtensionContext, container: string, { worker: address, packs }: { worker: string; packs: Pack[] }): Promise<OpenFiles> {
  const engine = await askForPort(context);
  const news = new SharedArrayBuffer(4);
  const worker = new Worker(address, { name: 'files' });
  context.subscriptions.push({ dispose: () => worker.terminate() });
  await new Promise<void>((resolve, reject) => {
    worker.onmessage = () => resolve();
    worker.onerror = (event) => reject(new Error(event.message || `Cannot load ${address}`));
    worker.postMessage({ engine, container, news, packs } satisfies Start, [engine]);
  });
  const seat = (): Seat => {
    const { port1, port2 } = new MessageChannel();
    const place = { answers: new SharedArrayBuffer(ANSWER), news };
    worker.postMessage({ ...place, questions: port2 } satisfies Seat, [port2]);
    return { ...place, questions: port1 };
  };
  return { files: new SyncFiles(seat()), seat };
}

/** The page sends a new port to the engine for each message. See container-tools/page.ts. */
function askForPort({ messagePassingProtocol: page }: vscode.ExtensionContext): Promise<MessagePort> {
  if (!page) throw new Error('The page has no port for this extension');
  return new Promise((resolve) => {
    const listener = page.onDidReceiveMessage((message) => {
      listener.dispose();
      resolve(message as MessagePort);
    });
    page.postMessage('port');
  });
}
