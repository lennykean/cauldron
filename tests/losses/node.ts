// Cauldron in a process of Node: core/web/daemon.ts. Ending it costs little, so this is for many rounds.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { tree } from '../src/paths.ts';
import type { Cauldron } from './cauldron.ts';

/** How long a start may take, in milliseconds. */
const PATIENCE = 180_000;

export interface NodeOptions {
  /** Where everything is stored. */
  folder: string;
  socket: string;
  /** The worktree whose build runs. */
  build?: string;
}

export function inNode({ folder, socket, build = tree }: NodeOptions): Cauldron {
  let child: ChildProcess | undefined;
  let closed: Promise<void> = Promise.resolve();

  const start = async (): Promise<void> => {
    const daemon = spawn(process.execPath, ['--max-old-space-size=1500', join(build, 'core/web/daemon.ts'), '--socket', socket, '--folder', folder], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = daemon;
    let output = '';
    const isThere = Promise.withResolvers<void>();
    for (const stream of [daemon.stdout, daemon.stderr]) {
      stream.on('data', (piece) => {
        output = (output + piece).slice(-5000);
        if (output.includes('DOCKER_HOST=')) isThere.resolve();
      });
    }
    closed = new Promise((resolve) => daemon.once('close', () => resolve()));
    void closed.then(() => isThere.reject(new Error(`Cauldron does not start:\n${output.trim() || 'it says nothing'}`)));
    const patience = setTimeout(() => isThere.reject(new Error(`Cauldron did not start within ${PATIENCE / 1000} s:\n${output}`)), PATIENCE);
    await isThere.promise.finally(() => clearTimeout(patience));
  };

  const end = async (way: string): Promise<number> => {
    const at = performance.now();
    child?.kill(way === 'killed' ? 'SIGKILL' : 'SIGTERM');
    await closed;
    return at;
  };

  return { socket, ways: ['killed', 'stopped'], start, end };
}
