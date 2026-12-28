// The worker that translates code for all containers. packs-worker.ts starts it when there is something to do.

import { platform } from '#platform';
import { SLOT_BASE, SLOTS } from './jit.ts';
import { serve } from './rpc.ts';
import type { Job } from './translations.ts';

/** A module, and the addresses of its regions. */
export interface TranslatedBytes {
  bytes: Uint8Array<ArrayBuffer>;
  regions: Uint32Array;
}

/** cpu/crates/translator. */
interface TranslatorExports {
  memory: WebAssembly.Memory;
  reserve_code(length: number): number;
  reserve_targets(count: number): number;
  reserve_seen(count: number): number;
  translate(machine: number, start: number, always: number, memoryMode: number): number;
}

type Translate = (job: Job) => TranslatedBytes | null;

export function createTranslator(module: WebAssembly.Module): Translate {
  // The same code can read from a running program. That part is never used here.
  const unused = () => {
    throw new Error('The translator tried to look into a program');
  };
  const imports: WebAssembly.Imports = {};
  for (const { module: from, name } of WebAssembly.Module.imports(module)) (imports[from] ??= {})[name] = unused;
  const exports = new WebAssembly.Instance(module, imports).exports as unknown as TranslatorExports;

  return ({ file: { machine, start, memoryMode }, code, targets, always, seen }) => {
    // Every call can make the memory larger, so nothing keeps a view of it.
    const codeAt = exports.reserve_code(code.length);
    const targetsAt = exports.reserve_targets(targets.length);
    const seenAt = exports.reserve_seen(seen.length);
    new Uint8Array(exports.memory.buffer, codeAt, code.length).set(code);
    new Uint32Array(exports.memory.buffer, targetsAt, targets.length).set(targets);
    new Uint32Array(exports.memory.buffer, seenAt, seen.length).set(seen);
    const output = exports.translate(machine, start, always, memoryMode);
    if (!output) return null;
    const [at, length, entries, count] = new Uint32Array(exports.memory.buffer, output, 4);
    if (!length) return null;
    return {
      bytes: new Uint8Array(exports.memory.buffer, at, length).slice(),
      regions: new Uint32Array(exports.memory.buffer, entries, count).slice(),
    };
  };
}

/** No region begins here. */
const NOWHERE = 1;

/**
 * Lets the browser compile all regions now, and not when the first program needs them. The code is
 * there for all workers then. For that, this calls each region with an address that is not its own,
 * so it comes back at once.
 */
export function compileAll(module: WebAssembly.Module): void {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const table = new WebAssembly.Table({ element: 'anyfunc', initial: SLOT_BASE + SLOTS });
  const unused = () => {
    throw new Error('A region has run without a program');
  };
  const imports: WebAssembly.Imports = {};
  // The only global is the address that differs between emulators.
  const values = { memory, table, global: 0, function: unused } as Partial<Record<WebAssembly.ImportExportKind, WebAssembly.ImportValue>>;
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) (imports[from] ??= {})[name] = values[kind]!;
  const { exports } = new WebAssembly.Instance(module, imports);
  const call = (region: unknown) => (region as (cpu: number, pc: number, room: number) => bigint)(0, NOWHERE, 0);
  for (let slot = SLOT_BASE; slot < table.length; slot++) {
    const region = table.get(slot);
    if (region) call(region);
  }
  for (const region of Object.values(exports)) call(region);
}

platform.parent?.listen((base: string) => {
  const translator = platform.compile(platform.wasmFile('translator', base)).then(createTranslator);
  translator.catch(() => {}); // `translate` says it.
  serve(platform.parent, {
    translate: async (job: Job): Promise<TranslatedBytes | null> => (await translator)(job),
    compile: compileAll,
  });
});
