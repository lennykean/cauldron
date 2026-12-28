import type { OutputChunk } from '@cauldron/api-client';

const LINES_PER_BLOCK = 200;
const MAX_BLOCKS = 25;
/** A program can print without ever ending a line. */
const MAX_LINE = 16 * 1024;

export interface Block {
  id: number;
  lines: string[];
}

/**
 * Turns output into lines and keeps the last 5,000. The lines are in blocks, so that the
 * panel only has to draw the last block again when something is added.
 */
export class LogBuffer {
  readonly blocks: Block[] = [];
  readonly #decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  readonly #unfinished = { stdout: '', stderr: '' };
  #nextId = 0;

  add({ stream, data }: OutputChunk): void {
    const lines = (this.#unfinished[stream] + this.#decoders[stream].decode(data, { stream: true })).split('\n');
    this.#unfinished[stream] = lines.at(-1)!.length > MAX_LINE ? '' : lines.pop()!;
    for (const line of lines) {
      let block = this.blocks.at(-1);
      if (!block || block.lines.length === LINES_PER_BLOCK) this.blocks.push((block = { id: this.#nextId++, lines: [] }));
      block.lines.push(plain(line));
    }
    this.blocks.splice(0, this.blocks.length - MAX_BLOCKS);
  }

  /** Lines that have no end yet, such as a question that waits for an answer. */
  get unfinished(): string[] {
    return Object.values(this.#unfinished).filter(Boolean).map(plain);
  }
}

/** Without colors and other control sequences. After a carriage return, a line starts over. */
function plain(line: string): string {
  const text = line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '');
  return text.replace(/\r+$/, '').replace(/^.*\r/s, '');
}
