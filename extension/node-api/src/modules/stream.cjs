// `stream`

const stream = require('readable-stream');

/** Streams of the web and of Node, in both directions. */
stream.Readable.fromWeb ??= (web) => stream.Readable.from(web);
stream.Readable.toWeb ??= (readable) =>
  new ReadableStream({
    start(controller) {
      readable.on('data', (piece) => controller.enqueue(piece));
      readable.once('end', () => controller.close());
      readable.once('error', (error) => controller.error(error));
    },
    cancel: () => readable.destroy(),
  });

module.exports = stream;
