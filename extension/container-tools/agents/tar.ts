// Reads a tar archive as it comes, without keeping it: a program of an agent has 350 MB.

export interface TarFile {
  path: string;
  size: number;
  /** Whoever does not read it goes on with the next file. */
  content: ReadableStream<Uint8Array>;
}

const BLOCK = 512;

/** The files in it. Folders and links are left out. */
export async function* readTar(archive: ReadableStream<Uint8Array>): AsyncGenerator<TarFile> {
  const source = new Source(archive);
  /** A path that is too long for the header comes before it, in an entry of its own. */
  let longPath: string | undefined;
  try {
    while (true) {
      const header = await source.exactly(BLOCK);
      if (!header) return;
      if (header.every((byte) => byte === 0)) {
        // Whoever has compressed it can only say at the very end whether all of it was right.
        while (await source.atMost(BLOCK * BLOCK));
        return;
      }
      const text = (from: number, length: number) => new TextDecoder().decode(header.subarray(from, from + length)).replace(/\0.*$/s, '');
      const size = header[124]! & 0x80 ? binary(header.subarray(125, 136)) : parseInt(text(124, 12).trim() || '0', 8);
      const type = text(156, 1) || '0';
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (type === 'x' || type === 'L') {
        const extra = new TextDecoder().decode(await source.exactly(size));
        longPath = type === 'L' ? extra.replace(/\0+$/, '') : (/^\d+ path=(.*)$/m.exec(extra)?.[1] ?? longPath);
      } else {
        let left = size;
        if (type === '0') {
          const prefix = text(257, 5) === 'ustar' ? text(345, 155) : '';
          const content = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const chunk = left > 0 ? await source.atMost(left) : undefined;
              if (!chunk) {
                if (left > 0) controller.error(new Error('The archive ends too early'));
                else controller.close();
                return;
              }
              left -= chunk.length;
              controller.enqueue(chunk);
            },
          }, { highWaterMark: 0 });
          yield { path: longPath ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100)), size, content };
        }
        longPath = undefined;
        while (left > 0) left -= (await source.atMost(left))?.length ?? left;
      }
      await source.exactly(padding);
    }
  } finally {
    await source.end();
  }
}

/** Sizes from 8 GB on have no room as text. */
const binary = (bytes: Uint8Array): number => bytes.reduce((sum, byte) => sum * 256 + byte, 0);

/** The bytes of a stream, in the sizes that somebody asks for. */
class Source {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #rest: Uint8Array = new Uint8Array();

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  /** What is there already, or what comes next. Nothing at the end. */
  async atMost(size: number): Promise<Uint8Array | undefined> {
    while (this.#rest.length === 0) {
      const { value, done } = await this.#reader.read();
      if (done) return undefined;
      this.#rest = value;
    }
    const chunk = this.#rest.subarray(0, size);
    this.#rest = this.#rest.subarray(size);
    return chunk;
  }

  async exactly(size: number): Promise<Uint8Array | undefined> {
    const all = new Uint8Array(size);
    let filled = 0;
    while (filled < size) {
      const chunk = await this.atMost(size - filled);
      if (!chunk) {
        if (filled === 0) return undefined;
        throw new Error('The archive ends too early');
      }
      all.set(chunk, filled);
      filled += chunk.length;
    }
    return all;
  }

  end = (): Promise<void> => this.#reader.cancel().catch(() => {});
}
