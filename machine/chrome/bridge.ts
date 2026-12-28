// The side of `cli.ts run --chrome` that runs in the page. The CLI calls these
// functions through Chrome's DevTools, which only knows texts. See machine.ts.
import { Machine, type ContainerSpec, type MachineOptions, type ProcessHandle } from '../src/machine.ts';
import { pack, unpack } from './pack.ts';

/** The CLI provides this one. */
declare function toCli(text: string): void;

const send = (name: string, value: unknown) => toCli(pack([name, value]));

let machine: Machine;
const programs = new Map<number, ProcessHandle>();
let next = 1;

const functions: Record<string, (...args: any[]) => unknown> = {
  async start(options: MachineOptions) {
    const base = new URL('/dist/', location.href).href;
    machine = await Machine.start({
      ...options,
      base,
      onLog: (text) => send('log', text),
      onBroken: options.watchBroken ? (text) => send('broken', text) : undefined,
      onTrace: (event) => send('trace', event),
    });
    machine.broken.catch((error: Error) => send('panic', error.message));
  },
  async create(container: ContainerSpec, archive: string) {
    const response = await fetch(archive);
    if (!response.ok) throw new Error(`${archive}: ${response.status}`);
    await machine.create(container, new Uint8Array(await response.arrayBuffer()));
  },
  async run(method: 'start' | 'exec', ...args: unknown[]) {
    const program = await (machine[method] as (...args: unknown[]) => Promise<ProcessHandle>)(...args);
    programs.set(next, program);
    return { id: next++, pid: program.pid };
  },
  program: (id: number, method: 'output', ...args: []) => programs.get(id)![method](...args),
  machine: (method: 'statistics', ...args: []) => machine[method](...args),
};

/** Returns a text with the result, or with what went wrong. */
async function call(text: string): Promise<string> {
  const [name, ...args] = unpack(text) as [string, ...unknown[]];
  try {
    return pack({ value: await functions[name](...args) });
  } catch (error) {
    const { message, stack, ...details } = error as Error;
    return pack({ error: { message, stack, ...details } });
  }
}

Object.assign(globalThis, { callMachine: call });
