// The one call that starts everything: the engine, and the stand-in for the machine.

import { MessageConnection, messagePortChannel, type Connection } from '@cauldron/api-client';
import { Cauldron } from '../../../core/web/cauldron.ts';
import { standInConnection, StandInMachine, type StandInOptions } from './machine.ts';
import { Moments } from './moments.ts';

export interface StandIn {
  /** For clients, with everything that docs/docker-api.md describes. */
  connection: Connection;
  /** For what only the page may do that speaks for the person, such as adding a login. Views never have this one. */
  person: Connection;
  machine: StandInMachine;
  moments: Moments;
  stop(): void;
}

/**
 * `folder` is where the engine keeps what it knows: a path in Node, and otherwise a folder in the
 * browser's private file system. The browser's is emptied first, because the machine forgets
 * everything when the page goes away, and the engine must not remember more than that.
 */
export async function startStandIn({ folder = 'stand-in', ...options }: { folder?: string } & StandInOptions = {}): Promise<StandIn> {
  await clear(folder);
  const machine = new StandInMachine(options);
  const cauldron = await Cauldron.start({ folder, parts: machine });
  const { port } = await cauldron.connect();
  const engine = new MessageConnection(messagePortChannel(port));
  const person = await cauldron.connect({ canAnswer: true });
  const moments = new Moments(engine, machine.kernel);
  return {
    connection: standInConnection(engine, moments, machine.kernel.outside),
    person: new MessageConnection(messagePortChannel(person.port)),
    machine,
    moments,
    stop() {
      moments.close();
      cauldron.stop();
      machine.close();
    },
  };
}

async function clear(folder: string): Promise<void> {
  const root = await globalThis.navigator?.storage?.getDirectory?.();
  // After a reload, the worker of the page before can still have the files for a moment.
  for (let tries = 0; root && tries < 20; tries++) {
    try {
      return await root.removeEntry(folder, { recursive: true });
    } catch (error) {
      if ((error as Error).name === 'NotFoundError') return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
