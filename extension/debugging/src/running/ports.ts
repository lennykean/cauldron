// Which program somebody means with an address in launch.json. For Docker on a PC, `localhost:5678` is what a container
// has published. So that has to work here as well, although `localhost` is this container for its own programs.

import type { MachineProcess } from '@cauldron/api-client';
import type { Container } from './containers.ts';

export interface Address {
  container: Container;
  /** As the program in there has opened it. */
  port: number;
}

export function whoListens(host: string, port: number, containers: Container[], processes: Pick<MachineProcess, 'container' | 'listening'>[]): Address | undefined {
  const listens = ({ id }: Container, wanted: number) => processes.some(({ container, listening }) => container === id && listening.some((one) => one.protocol === 'tcp' && one.port === wanted));
  /** From outside, a program has the port that is published. Whoever knows the inner one means the same. */
  const inside = (container: Container): Address[] => {
    const ports = [...container.published.filter((one) => one.port === port).map(({ to }) => to), port];
    return ports.filter((one) => listens(container, one)).map((one) => ({ container, port: one }));
  };
  const [own, ...others] = containers;
  if (/^(localhost|127\..*|::1|0\.0\.0\.0|host\.docker\.internal)$/.test(host)) {
    if (own && listens(own, port)) return { container: own, port };
    const published = others.filter((container) => container.published.some((one) => one.port === port));
    return [...published, ...others].flatMap(inside)[0];
  }
  return others.filter(({ service, name }) => host === service || host === name).flatMap(inside)[0];
}
