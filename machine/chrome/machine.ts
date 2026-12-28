// A machine that runs in a page of a headless Chrome, for `cli.ts run --chrome`.
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFiles } from '../build.ts';
import type { ContainerSpec, Machine, MachineEvents, MachineOptions, ProcessHandle } from '../src/machine.ts';
import type { NewFile } from '../src/files.ts';
import { startChrome } from './chrome.ts';
import { pack, unpack } from './pack.ts';
import { startServer } from './server.ts';

/** What the CLI needs of a machine. */
export type CliMachine = Pick<Machine, 'addFiles' | 'start' | 'exec' | 'kill' | 'readFile' | 'remove' | 'processes' | 'statistics' | 'stop' | 'broken' | 'save' | 'restore' | 'forget'> & {
  /** `archive` is the path of a tar file. */
  createFrom(container: ContainerSpec, archive: string): Promise<void>;
};

export async function startInChrome(
  { onLog, onBroken, onTrace, ...options }: MachineOptions & MachineEvents,
): Promise<CliMachine> {
  const files = await buildFiles({ more: [fileURLToPath(new URL('./bridge.ts', import.meta.url))] });
  files.set('index.html', new TextEncoder().encode('<!doctype html><script type="module" src="bridge.js"></script>'));
  const sources: Parameters<typeof startServer>[0] = { dist: files };
  const server = await startServer(sources);
  const chrome = await startChrome();
  const panic = Promise.withResolvers<never>();
  panic.promise.catch(() => {});
  const news: Record<string, (value: any) => void> = {
    log: onLog!,
    broken: (text) => onBroken?.(text),
    trace: (event) => onTrace?.(event),
    panic: (message) => panic.reject(new Error(message)),
  };
  const page = await chrome.openPage(`${server.url}/dist/index.html`, {
    onConsole: (type, text) => onLog!(`[${type}] ${text}`),
    functions: {
      toCli(text) {
        const [name, value] = unpack(text) as [string, unknown];
        news[name](value);
      },
    },
  });
  const call = async (...args: unknown[]): Promise<any> => {
    const reply = await page.evaluate(`callMachine(${JSON.stringify(pack(args))})`);
    const { value, error } = unpack(reply) as { value: unknown; error?: { message: string } };
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  };
  const stop = async () => {
    await chrome.close();
    server.close();
  };
  try {
    await call('start', { ...options, watchBroken: Boolean(onBroken) });
  } catch (error) {
    await stop();
    throw error;
  }
  const start = async (method: 'start' | 'exec', ...args: unknown[]): Promise<ProcessHandle> => {
    const { id, pid } = await call('run', method, ...args);
    const of = (name: string) => (...args: unknown[]) => call('program', id, name, ...args);
    return {
      pid,
      output: of('output'),
      input: of('input'),
      endInput: of('endInput'),
      signal: of('signal'),
      resize: of('resize'),
      exit: of('exit'),
    };
  };
  return {
    broken: panic.promise,
    createFrom(container, archive) {
      sources.archive = dirname(archive);
      return call('create', container, `/archive/${encodeURIComponent(basename(archive))}`);
    },
    addFiles: (container: string, files: [string, NewFile][]) => call('machine', 'addFiles', container, files),
    start: (container) => start('start', container),
    exec: (container, program) => start('exec', container, program),
    kill: (container, pid, signal) => call('machine', 'kill', container, pid, signal),
    readFile: (container, path) => call('machine', 'readFile', container, path),
    remove: (container) => call('machine', 'remove', container),
    processes: (container) => call('machine', 'processes', container),
    statistics: () => call('machine', 'statistics'),
    save: () => call('machine', 'save'),
    restore: (moment) => call('machine', 'restore', moment),
    forget: (moment) => call('machine', 'forget', moment),
    stop,
  };
}
