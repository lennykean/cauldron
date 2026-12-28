// `process`. It speaks for a process in the container that does not exist.

import { EventEmitter } from 'events';
import { getHost, systemError } from '../host.ts';

const started = performance.now();

/** The variables of the container. The host is not there yet when code for Node starts to load. */
const env = new Proxy({} as Record<string, string | undefined>, {
  get: (own, name) => (typeof name === 'string' ? (name in own ? own[name] : theirs()[name]) : undefined),
  has: (own, name) => name in own || name in theirs(),
  ownKeys: (own) => [...new Set([...Reflect.ownKeys(own), ...Reflect.ownKeys(theirs())])],
  getOwnPropertyDescriptor: (own, name) => (name in own || name in theirs() ? { value: own[name as string] ?? theirs()[name as string], writable: true, enumerable: true, configurable: true } : undefined),
});

function theirs(): Readonly<Record<string, string>> {
  try {
    return getHost().env;
  } catch {
    return {};
  }
}

/** Whether processes were there when somebody asked last. */
const alive = new Map<number, boolean>();

const hrtime = Object.assign(
  (since?: [number, number]): [number, number] => {
    const now = performance.now() - started;
    const [seconds, nanoseconds] = [Math.floor(now / 1000), Math.floor((now % 1000) * 1e6)];
    if (!since) return [seconds, nanoseconds];
    const difference = (seconds - since[0]) * 1e9 + nanoseconds - since[1];
    return [Math.floor(difference / 1e9), difference % 1e9];
  },
  { bigint: () => BigInt(Math.round((performance.now() - started) * 1e6)) },
);

export const process = Object.assign(new EventEmitter(), {
  title: 'node',
  platform: 'linux',
  arch: 'arm64',
  version: 'v24.0.0',
  versions: { node: '24.0.0' } as Record<string, string>,
  release: { name: 'node' },
  pid: 1,
  ppid: 0,
  argv: ['node'],
  argv0: 'node',
  execArgv: [] as string[],
  execPath: '/usr/local/bin/node',
  exitCode: undefined as number | undefined,
  features: {},
  config: { variables: {} },
  env,
  hrtime,
  cwd: () => '/',
  umask: () => 0o022,
  uptime: () => (performance.now() - started) / 1000,
  memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
  cpuUsage: () => ({ user: 0, system: 0 }),
  nextTick: (callback: (...args: any[]) => void, ...args: unknown[]) => queueMicrotask(() => callback(...args)),
  emitWarning: (warning: string | Error) => console.warn(warning),
  exit(_code?: number) {},
  /**
   * Node tells at once whether there is such a process. The answer here is the one from the last time that somebody
   * asked, which is soon enough for code that asks once a second.
   */
  kill(pid: number, signal: string | number = 'SIGTERM'): true {
    const host = getHost();
    if (signal !== 0) {
      void host.spawn('kill', [`-${String(signal).replace(/^SIG/, '')}`, String(pid)], { env: { ...host.env } }).ended.catch(() => {});
      return true;
    }
    void host.isAlive(pid).then((isAlive) => alive.set(pid, isAlive), () => {});
    if (alive.get(pid) === false) {
      alive.delete(pid);
      throw systemError('ESRCH', 'kill');
    }
    return true;
  },
});

