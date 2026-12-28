// `zlib`: only unpacking, with the browser's own code.

import { Buffer } from 'buffer';
import { Transform } from 'stream';
import { systemError } from '../host.ts';

function unpack(format: CompressionFormat): Transform {
  const { readable, writable } = new DecompressionStream(format);
  const writer = writable.getWriter();
  const stream: Transform = new Transform({
    transform(data, _encoding, done) {
      writer.write(new Uint8Array(data)).then(() => done(), done);
    },
    flush(done) {
      Promise.all([writer.close(), reading]).then(() => done(), done);
    },
  });
  const reading = (async () => {
    for await (const piece of readable) stream.push(Buffer.from(piece));
  })();
  reading.catch(() => {});
  return stream;
}

const cannot = (name: string) => (): never => {
  throw systemError('ENOSYS', name);
};

export const createGunzip = () => unpack('gzip');
export const createUnzip = createGunzip;
export const createInflate = () => unpack('deflate');
export const createInflateRaw = () => unpack('deflate-raw');
export const createBrotliDecompress = cannot('brotli');
export const createZstdDecompress = cannot('zstd');
export const createDeflateRaw = cannot('deflate');
export const createGzip = cannot('gzip');
export const constants = { Z_SYNC_FLUSH: 2, Z_DEFAULT_WINDOWBITS: 15, Z_BEST_SPEED: 1, BROTLI_OPERATION_FLUSH: 1 };
export const { Z_SYNC_FLUSH, Z_DEFAULT_WINDOWBITS } = constants;

export default { createGunzip, createUnzip, createInflate, createInflateRaw, createBrotliDecompress, createZstdDecompress, createDeflateRaw, createGzip, constants, Z_SYNC_FLUSH, Z_DEFAULT_WINDOWBITS };
