/** Bytes that arrived in pieces and are taken out in other pieces. Copies only what is spread over several. */
export class ByteQueue {
  readonly #chunks: Uint8Array[] = [];
  #length = 0;

  get length(): number {
    return this.#length;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#length += chunk.length;
  }

  /** Puts bytes back in front. */
  unshift(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.unshift(chunk);
    this.#length += chunk.length;
  }

  /** The byte at this place. There has to be one. */
  at(index: number): number {
    for (const chunk of this.#chunks) {
      if (index < chunk.length) return chunk[index]!;
      index -= chunk.length;
    }
    throw new RangeError('There are not that many bytes');
  }

  /** Where this byte is, from `from` on, or -1. */
  indexOf(byte: number, from = 0): number {
    let start = 0;
    for (const chunk of this.#chunks) {
      const found = from < start + chunk.length ? chunk.indexOf(byte, Math.max(0, from - start)) : -1;
      if (found >= 0) return start + found;
      start += chunk.length;
    }
    return -1;
  }

  /** Takes out exactly this many bytes. There have to be as many. */
  take(length: number): Uint8Array {
    if (length > this.#length) throw new RangeError('There are not that many bytes');
    const first = this.#chunks[0];
    if (!first || length <= first.length) return length === 0 ? new Uint8Array(0) : this.takeSome(length);
    const result = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const piece = this.takeSome(length - done);
      result.set(piece, done);
      done += piece.length;
    }
    return result;
  }

  /** Takes out what is there in one piece, at most this many bytes. Empty if there is nothing. */
  takeSome(limit: number = Infinity): Uint8Array {
    const first = this.#chunks[0];
    if (!first || limit <= 0) return new Uint8Array(0);
    if (first.length <= limit) this.#chunks.shift();
    else this.#chunks[0] = first.subarray(limit);
    const piece = first.length <= limit ? first : first.subarray(0, limit);
    this.#length -= piece.length;
    return piece;
  }

  clear(): void {
    this.#chunks.length = 0;
    this.#length = 0;
  }
}
