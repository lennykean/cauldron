// The emulator without our kernel: a small kernel in JavaScript answers the programs' calls.
// This is for work on the emulator. If a program fails on our machine and works here, the
// problem is in the kernel or the machine.
//
// `mock-moving` also moves the program to new memories and new workers all the time, as if it
// were saved and loaded again. The programs must not notice.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MockKernel } from '../../cpu/test/mock-kernel.mjs';
import { Entry, readTar } from '../../cpu/test/mock-files.mjs';
import { getRoot } from './images.ts';
import { rootfsFolder } from './paths.ts';
import type { Command, Outcome, Target } from './types.ts';

export interface MockOptions {
  name?: string;
  /** In milliseconds. 0 means never. */
  moveEvery?: number;
  /** The emulator for all programs. Usually this follows from their addresses. */
  emulator?: string;
}

export class Mock implements Target {
  readonly name: string;
  readonly #options: { moveEvery: number; emulator: string | undefined };

  constructor({ name = 'mock', moveEvery = 0, emulator }: MockOptions = {}) {
    this.name = name;
    this.#options = { moveEvery, emulator };
  }

  async run(command: Command, limitSeconds: number): Promise<Outcome> {
    const file = await getRoot(command.image);
    const config = JSON.parse(readFileSync(join(rootfsFolder, `${file}.json`), 'utf8')) as { Env?: string[] };
    const root = readTar(join(rootfsFolder, `${file}.tar`));
    for (const { from, path } of command.files ?? []) addFile(root, path, readFileSync(from));
    const kernel = new MockKernel({ root, ...this.#options, onOutput: undefined });
    const env = [...(config.Env ?? []), 'HOSTNAME=test', 'HOME=/root', ...(command.env ?? [])];
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limitSeconds * 1000); });
    const ended = kernel.run(command.args, { env, input: command.input, cwd: command.workingDir });
    const result = await Promise.race([ended, limit]);
    clearTimeout(timer);
    if (!result) kernel.stop();
    const { stdout, stderr, problems } = result ?? kernel.result();
    return {
      code: result ? (result.code ?? 128 + result.signal) : null,
      stdout,
      stderr: [stderr, ...problems].join('\n'),
      ms: Math.round(performance.now() - start),
      timedOut: !result,
    };
  }

  async close(): Promise<void> {}
}

function addFile(root: Entry, path: string, data: Uint8Array): void {
  const names = path.split('/').filter(Boolean);
  let folder = root;
  for (const name of names.slice(0, -1)) {
    if (!folder.children!.has(name)) folder.children!.set(name, new Entry('folder', 0o755));
    folder = folder.children!.get(name)!;
  }
  folder.children!.set(names.at(-1)!, new Entry('file', 0o755, { data, size: data.length }));
}
