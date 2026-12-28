// The page's side of the door for installed extensions, see door.ts.

import type { Surroundings } from '../place.ts';
import type { Answer, Start } from './worker.ts';

export interface DoorOptions {
  /** Returns a port to the engine. It stays among our own code. */
  connect(): MessagePort;
  /** Where the programs of this window run. Fails if it has no project. */
  enter(): Promise<Pick<Surroundings, 'container' | 'env' | 'runAs'> & { folder: string }>;
}

export interface Doors {
  /** For the worker with the foreign code. */
  port: MessagePort;
  /** Ends its programs. The browser does not tell us when a worker is gone. */
  close(): void;
}

/**
 * Makes a port for a worker with foreign code. The bytes do not go through the page's own thread, because everything
 * that is drawn there would wait for them, and they for it.
 */
export function openDoors({ connect, enter }: DoorOptions): Doors {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'doors' });
  const [{ port1, port2 }, engine] = [new MessageChannel(), connect()];
  // It asks for each program, because the container is another one after a rebuild.
  worker.onmessage = async ({ data: id }: MessageEvent<number>) => {
    const answer: Answer = await enter().then(
      ({ container, env, runAs, folder }) => ({ id, order: { container, env, user: runAs, folder } }),
      ({ message }: Error) => ({ id, problem: message }),
    );
    worker.postMessage(answer);
  };
  worker.postMessage({ engine, doors: port1 } satisfies Start, [engine, port1]);
  return { port: port2, close: () => worker.postMessage('close') };
}
