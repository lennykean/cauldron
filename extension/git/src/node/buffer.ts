// Node's `Buffer`, from the package of the same name. It reads long texts with the browser's decoder, which is
// many times faster than its own.

import { Buffer } from 'buffer/';

const { toString } = Buffer.prototype;
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

Buffer.prototype.toString = function (this: Buffer, encoding?: BufferEncoding, start = 0, end = this.length) {
  if (encoding && encoding !== 'utf8' && encoding !== 'utf-8') return toString.call(this, encoding, start, end);
  return decoder.decode(this.subarray(start, end));
};

export { Buffer };
export * from 'buffer/';
