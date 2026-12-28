// A worker of the page for the door of installed extensions, see door.ts. It has a port to the engine, which can do
// everything. So nothing that comes from the other side may ever be more than bytes here.

import { CauldronClient, DockerClient, MessageConnection, messagePortChannel } from '@cauldron/api-client';
import { startProgram, type Order } from '../src/programs.ts';
import { PROGRAM, serveDoors } from './door.ts';

export interface Start {
  engine: MessagePort;
  doors: MessagePort;
}

/** Where the program shall run, or why it cannot. */
export type Answer = { id: number; order: Omit<Order, 'command'> } | { id: number; problem: string };

/** Programs that do not end by themselves get this long, in milliseconds. */
const LAST_MOMENT = 5000;

const asked = new Map<number, PromiseWithResolvers<Omit<Order, 'command'>>>();
let last = 0;
function whereToRun(): Promise<Omit<Order, 'command'>> {
  const answer = Promise.withResolvers<Omit<Order, 'command'>>();
  asked.set(++last, answer);
  self.postMessage(last);
  return answer.promise;
}

let end = () => {};
self.onmessage = ({ data }: MessageEvent<Start | Answer | 'close'>) => {
  if (data === 'close') {
    end();
    setTimeout(() => self.close(), LAST_MOMENT);
    return;
  }
  if ('id' in data) {
    if ('problem' in data) asked.get(data.id)?.reject(new Error(data.problem));
    else asked.get(data.id)?.resolve(data.order);
    asked.delete(data.id);
    return;
  }
  const { engine, doors } = data;
  const connection = new MessageConnection(messagePortChannel(engine));
  const [docker, cauldron] = [new DockerClient(connection), new CauldronClient(connection)];
  end = serveDoors(doors, async () => startProgram(docker, cauldron, { ...(await whereToRun()), command: [PROGRAM] }));
};
