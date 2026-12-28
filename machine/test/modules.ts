// Small wasm modules for tests: translated code in the form that the emulator gives it, and programs.
import { SLOT_BASE, SLOTS } from '../src/jit.ts';

const leb = (value: number): number[] => {
  const bytes: number[] = [];
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80);
  return [...bytes, value];
};
/** Numbers in code are signed. */
const signed = (value: number | bigint): number[] => {
  const bytes: number[] = [];
  for (let rest = BigInt(value); ; ) {
    const byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if ((rest === 0n && !(byte & 0x40)) || (rest === -1n && byte & 0x40)) return [...bytes, byte];
    bytes.push(byte | 0x80);
  }
};
const vector = (items: number[][]): number[] => [...leb(items.length), ...items.flat()];
const text = (value: string): number[] => vector([...new TextEncoder().encode(value)].map((byte) => [byte]));
const section = (id: number, content: number[]): number[] => [id, ...leb(content.length), ...content];

const I32 = 0x7f;
const I64 = 0x7e;
const FUNCREF = 0x70;

/** What a region returns in the upper half if it is not the one for the address. The address is in the lower one. */
export const MISSING = 7n << 32n;

/** `if (pc !== address) return MISSING | pc; return result;` */
const region = (address: number, result: number): number[] => [
  0,
  0x20, 1, 0x41, ...signed(address), 0x47, 0x04, 0x40, 0x42, ...signed(MISSING), 0x20, 1, 0xad, 0x84, 0x0f, 0x0b,
  0x42, ...signed(result), 0x0b,
];

/**
 * A module with one function for each region, which returns the number that belongs
 * to its address. Each one goes to its slot in the table. If two have the same slot, the
 * module exports the second one.
 */
export function translatedModule(regions: [address: number, result: number][]): Uint8Array<ArrayBuffer> {
  const addresses = new Uint8Array(Uint32Array.from(regions, ([address]) => address).buffer);
  const slot = (address: number) => SLOT_BASE + ((address >>> 2) & (SLOTS - 1));
  const slots = regions.map(([address]) => slot(address));
  const functions = regions.map(([address], index) => ({ address, index, isFirst: slots.indexOf(slots[index]) === index }));
  return new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(0, [...text('regions'), ...addresses]),
    ...section(1, vector([[0x60, ...vector([[I32], [I32], [I32]]), ...vector([[I64]])]])),
    ...section(2, vector([[...text('env'), ...text('table'), 1, FUNCREF, 0, ...leb(SLOT_BASE)]])),
    ...section(3, vector(regions.map(() => [0]))),
    ...section(7, vector(functions.filter(({ isFirst }) => !isFirst)
      .map(({ address, index }) => [...text(address.toString(16)), 0, ...leb(index)]))),
    ...section(9, vector(functions.filter(({ isFirst }) => isFirst)
      .map(({ address, index }) => [0, 0x41, ...signed(slot(address)), 0x0b, ...vector([leb(index)])]))),
    ...section(10, vector(regions.map(([address, result]) => {
      const code = region(address, result);
      return [...leb(code.length), ...code];
    }))),
  ]);
}

/** Instructions for `wasmProgram`. */
export const LOOP_FOREVER = [0x03, 0x40, 0x0c, 0, 0x0b];
export const exitWith = (status: number): number[] => [0x41, ...signed(status), 0x10, 0];

/** A program for wosix. `start` is its start function, if there is one, and `main` is `_start`. */
export function wasmProgram({ start, main }: { start?: number[]; main: number[] }): Uint8Array<ArrayBuffer> {
  const code = (instructions: number[]) => [...leb(instructions.length + 2), 0, ...instructions, 0x0b];
  const functions = start ? [main, start] : [main];
  const [MAIN, FIRST_START] = [1, 2]; // Function 0 is `exit`.
  return new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vector([[0x60, 1, I32, 0], [0x60, 0, 0]])),
    ...section(2, vector([
      [...text('wosix_1'), ...text('exit'), 0, 0],
      [...text('env'), ...text('memory'), 2, 0, 1],
    ])),
    ...section(3, vector(functions.map(() => [1]))),
    ...section(7, vector([[...text('_start'), 0, MAIN]])),
    ...(start ? section(8, [FIRST_START]) : []),
    ...section(10, vector(functions.map(code))),
  ]);
}
