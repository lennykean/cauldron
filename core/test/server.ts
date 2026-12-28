/** Starts the engine as a program on this PC. */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const program = join(import.meta.dirname, '../dist', 'wci-core-server');

export interface Server {
  /** For example `http://127.0.0.1:23750`. */
  address: string;
  /** New each time the server starts. */
  token: string;
  /** Kills it, as if the PC had crashed. */
  close(): Promise<void>;
}

/** Without `data`, a folder, everything is gone when the server stops. */
export async function startServer({ port = 0, data }: { port?: number; data?: string } = {}): Promise<Server> {
  if (!existsSync(program)) throw new Error('The server is missing. Run: npm run build');
  // It stops together with this process, whatever happens.
  const args = ['--stop-with-stdin', '--port', String(port), ...(data ? ['--data', data] : [])];
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const text = await new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', resolve);
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`The server stopped with code ${code}`)));
  });
  const [, address, token] = /(http:\S+)\/#(\w+)/.exec(text) ?? [];
  if (!address || !token) throw new Error(`Unexpected output: ${text}`);
  return {
    address,
    token,
    close: async () => {
      child.kill();
      await exited;
    },
  };
}
