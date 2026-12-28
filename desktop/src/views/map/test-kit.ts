// Lines of the machine for the tests of this folder.

import type { ConnectionEnd, Machine, MachineConnection, MachineProcess } from '@cauldron/api-client';

export const end = (container: string | null, more: Partial<ConnectionEnd> = {}): ConnectionEnd => ({ container, pid: null, address: '172.18.0.2', port: 80, name: null, ...more });

/** `client` is null for a browser on the PC, which comes in through port 8080. */
export function connection(id: number, client: string | null, server: string | null, more: Partial<MachineConnection> = {}): MachineConnection {
  return { id, protocol: 'tcp', client: end(client), server: end(server), published: client ? null : 8080, through: null, opened: 0, closed: null, error: null, sent: 0, received: 0, sentAt: null, receivedAt: null, ...more };
}

export const line = (time: number, connections: MachineConnection[] = [], processes: MachineProcess[] = []): Machine => ({
  time,
  cpus: 4,
  memory: { used: 0, total: 0 },
  containers: [...Map.groupBy(processes, ({ container }) => container)].map(([id, own]) => ({ id, cpu: sum(own.map(({ cpu }) => cpu)), memory: sum(own.map(({ memory }) => memory)) })),
  processes,
  connections,
  events: [],
  missed: 0,
});
const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0);

export const process = (container: string, pid: number, more: Partial<MachineProcess> = {}): MachineProcess => ({
  container,
  pid,
  parent: 0,
  name: 'app',
  command: 'app',
  user: 'root',
  state: 'sleeping',
  threads: 1,
  started: 0,
  cpu: 0,
  memory: 20 * 2 ** 20,
  listening: [],
  ...more,
});
