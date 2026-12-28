// Runs our programs in a container of the kernel, in Node.
import { setTimeout as sleep } from 'node:timers/promises';
import '../../../kernel/test/node/browser.mjs';
import { Container } from '../../../kernel/web/container.js';
import { imageFiles } from '../build.ts';

export interface File {
  content?: Uint8Array;
  link?: string;
  mode?: number;
  uid?: number;
  gid?: number;
  /** In milliseconds since 1970. */
  time?: number;
}
export type Files = Record<string, File>;

export { Container };

/** For tests that are not about the command. */
const NO_COMMAND = Buffer.from('#!/bin/sh\necho "There is no command in this test" >&2\nexit 1\n');

/** The files of our image without the command, in the form that the kernel's test page takes. */
export const image = (): Files =>
  Object.fromEntries([...imageFiles({ cauldron: NO_COMMAND, tools: NO_COMMAND }).values()].map(({ path, ...file }) => [`/${path}`, file]));

export interface Result {
  code: number;
  output: string;
  /** What the kernel or a worker had to say. */
  log: string[];
}

/** Runs a program without a terminal, like `docker run`. Every byte is one character. */
export async function run(files: Files, args: string[], env: string[], seconds: number): Promise<Result> {
  const log: string[] = [];
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const container = await Container.start({
    files,
    env,
    args: ['/bin/sh', '-c', `${args.map(quote).join(' ')} > /tmp/output 2>&1 < /dev/null`],
    onOutput: () => {},
    onLog: (text: string) => log.push(text),
  });
  const over = new AbortController();
  const late = (seconds: number) => sleep(seconds * 1000, undefined, { signal: over.signal }).catch(() => undefined);
  try {
    const status = await Promise.race([container.ended, late(seconds)]);
    if (status === undefined) log.push(`still running after ${seconds} seconds`);
    const code = status === undefined ? -1 : status & 0x7f ? 128 + (status & 0x7f) : status >> 8;
    // If the kernel is stuck, it does not answer either. A PC with a lot to do needs more than ten seconds.
    const output = await Promise.race([container.read('/tmp/output'), late(60)]);
    if (!output) log.push('the kernel does not answer');
    return { code, output: Buffer.from(output ?? []).toString('latin1'), log };
  } catch (error) {
    return { code: -1, output: '', log: [...log, String(error)] };
  } finally {
    over.abort();
    container.stop();
  }
}
