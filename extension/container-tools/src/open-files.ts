// Big files, which VS Code reads and writes in pieces, so that nobody has to have a whole one in memory. The
// requests of the engine are streams, and VS Code goes through a file from its start to its end.

type Bytes = ReadableStream<Uint8Array>;

interface Reading {
  start(): Promise<Bytes>;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  position: number;
  /** What has come and nobody has asked for yet. */
  rest: Uint8Array;
}

interface Writing {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  position: number;
  /** Settles when the engine has all of it. */
  done: Promise<void>;
}

const NOTHING = new Uint8Array();

export class OpenFiles {
  readonly #files = new Map<number, Reading | Writing>();
  #next = 1;

  /** `start` can come again: it begins at the start of the file each time. */
  async read(start: () => Promise<Bytes>): Promise<number> {
    return this.#add({ start, reader: (await start()).getReader(), position: 0, rest: NOTHING });
  }

  write(finish: (data: Bytes) => Promise<void>): number {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const done = finish(readable);
    // Whoever writes or closes hears of it.
    done.catch(() => {});
    return this.#add({ writer: writable.getWriter(), position: 0, done });
  }

  /** Puts up to `into.length` bytes there, and returns how many. 0 at the end of the file. */
  async readInto(id: number, position: number, into: Uint8Array): Promise<number> {
    const file = this.#files.get(id);
    if (!file || !('reader' in file)) throw new Error('The file is not open for reading');
    if (position < file.position) {
      void file.reader.cancel().catch(() => {});
      Object.assign(file, { reader: (await file.start()).getReader(), position: 0, rest: NOTHING });
    }
    while (file.position + file.rest.length <= position) {
      file.position += file.rest.length;
      const { value, done } = await file.reader.read();
      file.rest = value ?? NOTHING;
      if (done) return 0;
    }
    const piece = file.rest.subarray(position - file.position).subarray(0, into.length);
    into.set(piece);
    file.rest = file.rest.subarray(position - file.position + piece.length);
    file.position = position + piece.length;
    return piece.length;
  }

  async writeFrom(id: number, position: number, data: Uint8Array): Promise<number> {
    const file = this.#files.get(id);
    if (!file || !('writer' in file)) throw new Error('The file is not open for writing');
    if (position !== file.position) throw new Error('The file can only be written from its start to its end');
    // The sender uses its memory again, and the piece can still be on its way then.
    const sent = file.writer.write(data.slice());
    // The engine can refuse the rest. It says why, and then nobody reads any more.
    await Promise.race([sent, file.done.then(() => sent)]);
    file.position += data.length;
    return data.length;
  }

  async close(id: number): Promise<void> {
    const file = this.#files.get(id);
    this.#files.delete(id);
    if (!file) return;
    if ('reader' in file) return file.reader.cancel().catch(() => {});
    file.writer.close().catch(() => {});
    await file.done;
  }

  #add(file: Reading | Writing): number {
    this.#files.set(this.#next, file);
    return this.#next++;
  }
}
