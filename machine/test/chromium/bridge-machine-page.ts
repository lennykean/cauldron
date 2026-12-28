// The side of bridge-machine.ts that runs in the page: a machine with one container.
import type { BridgeAddress, BridgeState } from '../../src/machine.ts';
import { ONLINE } from '../network-cases.ts';
import { type Container, Sandbox } from '../sandbox.ts';

/** What `onBridge` has said, the newest last. */
const states: (BridgeState | null)[] = [];
let sandbox: Sandbox;
let container: Container;

const read = async (path: string) => {
  const response = await fetch(`/${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const calls = {
  /** Starts the machine, and a container that publishes its port 80 as `hostPort`. */
  async start(hostPort: number) {
    sandbox = await Sandbox.start(read, { base: new URL('/dist/', location.href).href, onBridge: (state) => states.push(state) });
    container = await sandbox.container('alpine', { ...ONLINE, ports: [{ protocol: 'tcp', containerPort: 80, hostAddress: '0.0.0.0', hostPort }] });
    await container.start(['sleep', '1000']);
  },
  useBridge: (address: BridgeAddress | null) => sandbox.machine.useBridge(address),
  states: async () => states,
  /** Takes what the user was told since the last time. */
  refusals: async () => sandbox.news.refusals.splice(0),
  /** Runs a program in the container. */
  run: async (args: string[]) => (await container.exec(args)).result(),
  /** Runs a server that says hello to one visitor. Returns when it listens. */
  async serve() {
    const server = await container.exec(['nc', '-l', '-p', '80'], { input: true });
    await server.type('hello from the container\n');
    while (!(await sandbox.machine.listening(container.spec.id)).length) await new Promise((resolve) => setTimeout(resolve, 5));
  },
  stop: () => sandbox.stop(),
};

export type Calls = typeof calls;
Object.assign(globalThis, { calls });
