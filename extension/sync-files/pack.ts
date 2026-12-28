// Puts many files into one, for src/packs.ts. Only builds use this.

import { gzipSync } from 'node:zlib';

/** The names and sizes come first, as JSON, and its length before that. All of it is compressed. */
export function pack(files: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const index = Buffer.from(JSON.stringify(files.map(({ name, data }) => [name, data.length])));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(index.length);
  return gzipSync(Buffer.concat([length, index, ...files.map(({ data }) => data)]), { level: 9 });
}
