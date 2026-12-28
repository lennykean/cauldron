// Which of its ports a container really uses. An image can name more than its program opens.

import { useMachine } from './engine.ts';
import { listeningPorts } from './network.ts';
import { byListening, type Listening, type PublishedPort } from './ports.ts';

/** The ports in another order: first those where a program listens. As long as none does, nobody knows, and they stay. */
export function useListening(ports: PublishedPort[]): Listening[] {
  const ids = [...new Set(ports.map(({ container }) => container.Id))];
  const known = useMachine((picture) => {
    if (!picture || ids.length === 0) return undefined;
    const all = listeningPorts(picture.machine);
    return ids.flatMap((id) => [...new Set(all.get(id))].toSorted((a, b) => a - b).map((port) => `${id}/${port}`)).join(' ');
  });
  return byListening(ports, new Set(known ? known.split(' ') : []));
}
