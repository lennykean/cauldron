// Runs calls that a real strace has shown through `Tracer`, with the memory of that time.

import { Tracer, type TraceEvent, type TracerOptions } from '../../src/strace.ts';

/** Memory: its address, and the bytes in hexadecimal. `-16` instead means that 16 bytes could not be read. */
type Piece = [address: string, bytes: string];

/** One call, as the real strace saw it. */
export interface Recorded {
  pid?: number;
  number: number;
  /** Those at the end that do not matter can be missing. */
  args: string[];
  /** Null if the call never returned. */
  result: string | null;
  /** What strace has read before and after the call. */
  before: Piece[];
  after: Piece[];
  /** What strace has written before and after the call. */
  begin: string;
  end: string;
}

interface Range {
  start: number;
  bytes: Uint8Array;
}

const toRange = ([address, bytes]: Piece): Range[] =>
  bytes.startsWith('-') ? [] : [{ start: Number(address), bytes: Uint8Array.fromHex(bytes) }];

/** Memory that only exists where strace has looked at it. */
class Recording {
  #ranges: Range[] = [];
  /** Where the decoder has looked and strace has not. */
  missing: string[] = [];
  /** Where the decoder has looked. */
  used: [start: number, end: number][] = [];

  clear(): void {
    this.#ranges = [];
    this.missing = [];
    this.used = [];
  }

  add(pieces: Piece[]): void {
    this.#ranges.unshift(...pieces.flatMap(toRange));
  }

  read(address: number, length: number): Uint8Array | null {
    const result = new Uint8Array(length);
    for (let done = 0; done < length; ) {
      const at = address + done;
      const range = this.#ranges.find(({ start, bytes }) => at >= start && at < start + bytes.length);
      if (!range) {
        this.missing.push(`0x${at.toString(16)}`);
        return null;
      }
      const part = range.bytes.subarray(at - range.start, at - range.start + length - done);
      result.set(part, done);
      done += part.length;
    }
    this.used.push([address, address + length]);
    return result;
  }
}

export interface Shown {
  /** The text from before the call, if it was sent on its own. */
  begin: string | undefined;
  whole: string;
  missing: string[];
  used: [start: number, end: number][];
}

/** Decodes the calls of a recording, one after the other. Each process has a tracer of its own. */
export class Replay {
  readonly #options: TracerOptions;
  readonly #memory = new Recording();
  readonly #tracers = new Map<number, Tracer>();
  #events: TraceEvent[] = [];

  constructor(options: TracerOptions = {}) {
    this.#options = options;
  }

  run(call: Recorded): Shown {
    this.#memory.clear();
    this.#memory.add(call.before);
    this.#events = [];
    // They arrive as signed numbers.
    const [a0 = 0n, a1 = 0n, a2 = 0n, a3 = 0n, a4 = 0n, a5 = 0n] = call.args.map((value) =>
      BigInt.asIntN(64, BigInt(value)),
    );
    const wrapped = this.#tracerOf(call.pid ?? 1).wrap(() => {
      this.#memory.add(call.after);
      return BigInt.asIntN(64, BigInt(call.result ?? 0));
    });
    wrapped(call.number, a0, a1, a2, a3, a4, a5);
    let begin: string | undefined;
    let whole = '';
    for (const event of this.#events) {
      if (event.type !== 'call') continue;
      if (event.end === undefined) begin = event.begin;
      whole += (event.begin ?? '') + (event.end ?? '');
      if (event.result !== undefined) whole += ` = ${event.result}`;
    }
    const { missing, used } = this.#memory;
    return { begin, whole, missing, used };
  }

  #tracerOf(pid: number): Tracer {
    let tracer = this.#tracers.get(pid);
    if (!tracer) {
      const tracee = {
        memory: { buffer: new ArrayBuffer(0) } as unknown as WebAssembly.Memory,
        readShared: (address: number, length: number) => this.#memory.read(address, length),
        architecture: 'arm64' as const,
        pid: () => pid,
      };
      tracer = new Tracer(tracee, (event) => this.#events.push(event), { ...this.#options, shared: [0, 2 ** 53] });
      this.#tracers.set(pid, tracer);
    }
    return tracer;
  }
}

/** The line that strace has written, without what may differ: spaces, and the C library's texts for errors. */
export function expected({ begin, end }: Recorded): string {
  // Only the last `=` has the result behind it.
  return withoutText((begin + end).trimEnd().replace(/\)\s+= (?!.*\)\s+= )/s, ') = '));
}

export const withoutText = (line: string): string => line.replace(/( = -1 E\w+) \(.*\)$/, '$1');
