// For tests in Node: a machine with files on the disk, and containers that run the programs of
// kernel/programs. So they need no emulator.
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { Machine } from '../../src/machine.ts';
import type { Bytes, ContainerSpec, ProcessHandle } from '../../src/types.ts';
import { setUp } from './image.ts';
import { spec, volume } from './rig.ts';
import { type Entry, pack } from './tar.ts';

export const idOf = (number: number): string => number.toString(16).padStart(64, '0');
export const archive = (entries: Entry[]): Bytes => new Blob([pack(entries)]).stream();
const program = (name: string) => readFileSync(new URL(`../../../kernel/build/programs/${name}.wasm`, import.meta.url));

export async function outputOf(handle: ProcessHandle): Promise<string> {
  let text = '';
  for (let piece; (piece = await handle.output()); ) text += new TextDecoder().decode(piece.data);
  await handle.exit();
  return text;
}

/** The programs are in a volume. `image` is that of storage/image.ts. */
export async function prepare(t: TestContext) {
  const { folder, image } = await setUp(t);
  // In a browser, the memories of so many programs would be the limit.
  const pool = { maxMemories: 200 };
  const machine = await Machine.start({ storage: { folder }, pool, onLog: (line) => t.diagnostic(line) });
  t.after(() => machine.stop());
  const programs = ['cat', 'echo', 'launch'].map((name) => ({ path: name, content: program(name), mode: 0o755 }));
  await machine.writeFiles({ volume: 'programs' }, '/', archive(programs), { keepKind: false });
  const containerOf = (number: number, args: string[], input = false): ContainerSpec => {
    const container = spec(idOf(number), image, [volume('programs', '/programs'), volume('data', '/data')]);
    return { ...container, program: { ...container.program, args, input } };
  };
  return { machine, image, containerOf };
}
