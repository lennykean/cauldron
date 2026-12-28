// Runs scripts in a container that reaches a server on this PC, as with cauldron-bridge, or only
// Scry, as without it.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Container, type Files, image } from '../../../terminal/test/container.ts';
import { RESOLV_CONF } from '../../../../machine/src/dns.ts';
import { Machine } from '../../../../machine/src/machine.ts';
import { inNetwork } from '../../../../machine/test/sandbox.ts';
import type { TestServer } from './server.ts';

export interface Options {
  files: Files;
  env: string[];
  /** Is cauldron-bridge on? */
  bridge: boolean;
  seconds?: number;
}

export interface Outcome {
  code: number;
  output: string;
  /** What the user or a developer would see besides. */
  log: string[];
}

/** Runs `script` with /bin/sh in /work. The server's certificate is only trusted where the script says so. */
export async function runWithNetwork(server: TestServer, script: string, { files, env, bridge, seconds = 60 }: Options): Promise<Outcome> {
  const log: string[] = [];
  const authority = join(server.repositories, '../authority.pem');
  writeFileSync(authority, server.authority);
  const world = `${pathToFileURL(join(import.meta.dirname, 'bridge-off.ts')).href}?${encodeURIComponent(authority)}`;
  const machine = await Machine.start({
    onLog: (text: string) => log.push(text),
    onRefused: (refusal) => log.push(`refused: ${JSON.stringify(refusal)}`),
    network: bridge ? { rules: { allow: ['127.0.0.1'] } } : { isOffline: true, world },
  });
  let output = '';
  const container = await Container.start({
    machine,
    env,
    files: {
      ...image(), '/work': {}, '/home/dev': {}, ...files,
      '/etc/resolv.conf': { content: Buffer.from(RESOLV_CONF) },
      '/authority.pem': { content: Buffer.from(server.authority) },
      '/script': { content: Buffer.from(`cd /work\n${script}`), mode: 0o755 },
    },
    // Without a terminal, so that nothing asks for a password there or shows its progress.
    args: ['/bin/sh', '-c', '{ setsid /bin/sh /script 2>&1 < /dev/null; echo $? > /tmp/code; } | cat; exit $(cat /tmp/code)'],
    settings: { networks: [inNetwork(1, 2)] },
    onOutput: (data: Uint8Array) => (output += Buffer.from(data).toString('latin1')),
  });
  const timer = setTimeout(() => {
    log.push(`still running after ${seconds} seconds`);
    void machine.stop();
  }, seconds * 1000);
  try {
    const status = await container.ended;
    return { code: status >> 8, output: output.replaceAll('\r\n', '\n'), log };
  } catch (error) {
    return { code: -1, output: output.replaceAll('\r\n', '\n'), log: [...log, String(error)] };
  } finally {
    clearTimeout(timer);
    await machine.stop();
  }
}
