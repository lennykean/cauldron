// The projects that somebody works in, and what happens to one of them.

import { isUnsupported, type CauldronClient, type Environment, type ProjectOperation } from '@cauldron/api-client';
import { Cell } from './cell.ts';
import { afterEvent, beginSetup, SetupOutput, type Setup } from './setup.ts';

const RETRY_AFTER = 1000;
/** More often is not calm, and costs time. */
const PACE = 60;

const sleep = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

/** All of them, always as they are now. A real Docker has none. Undefined until the engine has answered. */
export async function followEnvironments({ environments }: CauldronClient, all: Cell<readonly Environment[] | undefined>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const list of await environments.followList({ signal })) all.set(list);
    } catch (error) {
      if (isUnsupported(error)) return all.set([]);
    }
    if (!signal.aborted) await sleep(RETRY_AFTER);
  }
}

/** One operation from its beginning on, also if somebody else has begun it. */
export class SetupFollower {
  readonly setup: Cell<Setup>;
  readonly output = new SetupOutput();

  constructor(operation: Pick<ProjectOperation, 'id' | 'command' | 'project' | 'started'>) {
    this.setup = new Cell(beginSetup(operation));
  }

  async follow({ environments }: CauldronClient, signal: AbortSignal): Promise<void> {
    let setup = this.setup.get();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tell = () => {
      timer = undefined;
      this.setup.set(setup);
    };
    try {
      for await (const event of await environments.follow(setup.id, { signal })) {
        this.output.add(event);
        setup = afterEvent(setup, event);
        timer ??= setTimeout(tell, PACE);
      }
    } catch {
      // The engine is gone, and its operations with it. The list says so.
    } finally {
      clearTimeout(timer);
      if (!signal.aborted) tell();
    }
  }
}
