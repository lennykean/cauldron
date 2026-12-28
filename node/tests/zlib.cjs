// Prints the same with every Node 24. Compressed bytes may differ, so only what comes out again counts.
const zlib = require('zlib'), { createHash, randomFillSync } = require('crypto'), { pipeline } = require('stream/promises'), { Readable, Writable } = require('stream');
const md5 = (data) => createHash('md5').update(data).digest('hex').slice(0, 12);
let seed = 7;
const random = (limit) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % limit; };
const make = (size, kind) => { const data = Buffer.alloc(size); for (let i = 0; i < size; i++) data[i] = kind === 0 ? 97 : kind === 1 ? 97 + random(6) : random(256); return data; };
const attempt = (act) => { try { const value = act(); return Buffer.isBuffer(value) ? `${value.length} ${md5(value)}` : String(value); } catch (error) { return `${error.name} ${error.code} ${error.errno} ${error.message}`; } };
const pairs = [['deflateSync', 'inflateSync'], ['gzipSync', 'gunzipSync'], ['deflateRawSync', 'inflateRawSync'], ['gzipSync', 'unzipSync'], ['deflateSync', 'unzipSync'], ['brotliCompressSync', 'brotliDecompressSync']];
(async () => {
  for (const size of [0, 1, 100, 16_384, 70_000, 700_000]) for (const kind of [0, 1, 2]) {
    const data = make(size, kind);
    for (const [compress, decompress] of pairs) {
      if (size > 100_000 && compress.startsWith('brotli')) continue;
      const small = zlib[compress](data);
      console.log(size, kind, decompress, attempt(() => zlib[decompress](small)), 'cut:', attempt(() => zlib[decompress](small.subarray(0, small.length >> 1))));
    }
  }
  const data = make(200_000, 1);
  for (const options of [{ level: 1 }, { level: 9 }, { level: 0 }, { windowBits: 9 }, { memLevel: 1 }, { strategy: zlib.constants.Z_HUFFMAN_ONLY }, { chunkSize: 64 }, { chunkSize: 1_000_000 }, { dictionary: data.subarray(0, 5000) }]) {
    const small = zlib.deflateSync(data, options);
    console.log(JSON.stringify(Object.keys(options)), attempt(() => zlib.inflateSync(small, options)), attempt(() => zlib.inflateSync(small)));
  }
  const members = Buffer.concat([zlib.gzipSync('one '), zlib.gzipSync('two '), zlib.gzipSync(data)]);
  console.log('members', attempt(() => zlib.gunzipSync(members)), attempt(() => zlib.gunzipSync(Buffer.concat([members, Buffer.alloc(10)]))), attempt(() => zlib.gunzipSync(Buffer.concat([members, Buffer.from('garbage')]))));
  console.log('garbage', attempt(() => zlib.gunzipSync(Buffer.from('not gzip at all'))), attempt(() => zlib.inflateSync(Buffer.from('nothing'))), attempt(() => zlib.brotliDecompressSync(Buffer.from('nothing here'))));
  console.log('limit', attempt(() => zlib.inflateSync(zlib.deflateSync(data), { maxOutputLength: 1000 })), attempt(() => zlib.deflateSync(data, { level: 42 })));
  console.log('crc32', zlib.crc32('hello'), zlib.crc32(data), zlib.crc32(data, 7), zlib.crc32(''));
  // As streams, with pieces of all sizes.
  for (const [make1, make2] of [['createGzip', 'createGunzip'], ['createDeflate', 'createInflate'], ['createBrotliCompress', 'createBrotliDecompress'], ['createGzip', 'createUnzip']]) {
    const hash = createHash('md5'); let size = 0;
    const pieces = function* () { for (let at = 0; at < data.length;) { const next = at + 1 + random(9000); yield data.subarray(at, next); at = next; } };
    const cut = async function* (source) { for await (const chunk of source) for (let at = 0; at < chunk.length;) { const next = at + 1 + random(700); yield chunk.subarray(at, next); at = next; } };
    await pipeline(Readable.from(pieces()), zlib[make1](make1.includes('Brotli') ? { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } } : {}), cut, zlib[make2](), new Writable({ write(chunk, _, done) { hash.update(chunk); size += chunk.length; done(); } }));
    console.log(make1, make2, size, hash.digest('hex').slice(0, 12), md5(data));
  }
  // Many at once, which take turns in the same memory.
  const many = await Promise.all(Array.from({ length: 40 }, async (_, index) => { const part = data.subarray(index * 1000, index * 5000); const small = await new Promise((resolve, reject) => zlib.gzip(part, (error, value) => error ? reject(error) : resolve(value))); return new Promise((resolve, reject) => zlib.gunzip(small, (error, value) => error ? reject(error) : resolve(md5(value) === md5(part)))); }));
  console.log('at once', many.length, many.every(Boolean));
  const gzip = zlib.createGzip(); const parts = [];
  gzip.on('data', (chunk) => parts.push(chunk));
  gzip.write('first'); await new Promise((resolve) => gzip.flush(resolve));
  console.log('flushed', attempt(() => zlib.gunzipSync(Buffer.concat(parts), { finishFlush: zlib.constants.Z_SYNC_FLUSH })));
  gzip.write('second'); await new Promise((resolve) => gzip.end(resolve));
  console.log('ended', attempt(() => zlib.gunzipSync(Buffer.concat(parts)).toString()));
  const deflate = zlib.createDeflate({ level: 9 }); const more = []; deflate.on('data', (chunk) => more.push(chunk));
  deflate.write(data.subarray(0, 50_000)); await new Promise((resolve) => deflate.params(0, zlib.constants.Z_DEFAULT_STRATEGY, resolve)); deflate.end(data.subarray(50_000)); await new Promise((resolve) => deflate.on('end', resolve));
  console.log('params', attempt(() => zlib.inflateSync(Buffer.concat(more))), md5(data));
  const broken = zlib.createGunzip(); broken.on('error', (error) => console.log('error event', error.code, error.errno, error.message)); broken.end('garbage');
})();
