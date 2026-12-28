// A machine with the program kernel/programs/packages.c, which does with a volume what
// `npm install`, `git checkout` and `rm -rf node_modules` do. For measurements and tests, in Node
// and in Chrome.
import type { DiskCounts, DiskOptions } from '../../src/disk.ts';
import { Machine, type MachineOptions } from '../../src/machine.ts';
import type { ContainerSpec } from '../../src/types.ts';
import type { Read } from '../sandbox.ts';
import { spec, volume } from './rig.ts';

/** What the program can do, one after the other. */
export type Step = 'install' | 'status' | 'read' | 'checkout' | 'remove' | 'verify';

const VOLUME = 'project';
/** An archive without files. The machine takes it away. */
const nothing = () => new Uint8Array(1024);

export class Packages {
  readonly machine: Machine;
  readonly #program: Uint8Array;
  readonly #container: ContainerSpec;
  /** Where it installs the packages. */
  readonly #folder: string;

  /** The volume keeps what an earlier machine with the same folder has put into it. */
  static async open(read: Read, storage: DiskOptions, options: MachineOptions = {}, volume = VOLUME): Promise<Packages> {
    const machine = await Machine.start({ ...options, storage, onLog: (text) => console.log(text) });
    try {
      return await Packages.#create(machine, await read('programs/packages.wasm'), volume, 'node_modules');
    } catch (error) {
      await machine.stop();
      throw error;
    }
  }

  static async #create(machine: Machine, program: Uint8Array, name: string, folder: string): Promise<Packages> {
    const id = Array.from(`${name}/${folder}`, (letter) => letter.charCodeAt(0).toString(16)).join('').padStart(64, 'f');
    const container = spec(id, '', [volume(name, '/work', { copy: false })]);
    await machine.create(container, nothing());
    await machine.addFiles(id, [['/bin/packages', { content: program.slice(), mode: 0o755 }]]);
    return new Packages(machine, program, container, folder);
  }

  private constructor(machine: Machine, program: Uint8Array, container: ContainerSpec, folder: string) {
    this.machine = machine;
    this.#program = program;
    this.#container = container;
    this.#folder = folder;
  }

  /** Copies the volume while programs use it. */
  copy(name: string): Promise<void> {
    return this.machine.copyFiles({ volume: VOLUME }, { volume: name });
  }

  /** Another container, for a copy of the volume or for another folder in it. */
  with({ volume = VOLUME, folder = 'node_modules' }): Promise<Packages> {
    return Packages.#create(this.machine, this.#program, volume, folder);
  }

  /** Returns what the program says about each step. */
  async run(files: number, ...steps: Step[]): Promise<string> {
    const args = ['/bin/packages', `/work/${this.#folder}`, String(files), ...steps];
    const program = await this.machine.start({ ...this.#container, program: { ...this.#container.program, args } });
    const decoder = new TextDecoder();
    let text = '';
    for (let part; (part = await program.output()); ) {
      const piece = decoder.decode(part.data, { stream: true });
      if (part.stream === 'stderr') console.log(piece.trimEnd());
      else text += piece;
    }
    const { code } = await program.exit();
    if (code) throw new Error(`packages ended with ${code}:\n${text}`);
    return text.trimEnd();
  }

  async counts(): Promise<DiskCounts> {
    return (await this.machine.statistics()).disk!;
  }

  stop(): Promise<void> {
    return this.machine.stop();
  }
}

/** Does everything once, and says how long it takes and what the disk had to do for it. */
export async function measurePackages(open: () => Promise<Packages>, files: number, say: (text: string) => void): Promise<void> {
  let packages = await open();
  const time = async (what: string, act: () => Promise<unknown>) => {
    const before = await packages.counts();
    const start = performance.now();
    const result = await act();
    const ms = performance.now() - start;
    const after = await packages.counts();
    const disk = `${after.reads - before.reads} reads with ${megabytes(after.read - before.read)}, `
      + `${after.writes - before.writes} writes with ${megabytes(after.written - before.written)}, ${after.flushes - before.flushes} flushes`;
    say(`${typeof result === 'string' ? result : `${what}: ${ms.toFixed(0)} ms`} (${disk})`);
  };
  const step = (...steps: Step[]) => time(steps.join(), () => packages.run(files, ...steps));
  const sync = () => time('  until all of it is safe', () => packages.machine.sync());
  await step('install');
  await sync();
  await step('status');
  await step('read');
  await time('copy the volume', () => packages.copy('copy'));
  await time('copy it while programs use it', async () => {
    const copying = packages.copy('again');
    const text = await packages.run(files, 'read', 'read');
    await copying;
    say(text);
  });
  await step('checkout');
  await sync();
  await packages.stop();
  const start = performance.now();
  packages = await open();
  say(`start again: ${(performance.now() - start).toFixed(0)} ms`);
  await step('status');
  await step('read');
  await step('remove');
  await sync();
  await packages.stop();
}

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;
