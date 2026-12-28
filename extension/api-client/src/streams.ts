// Docker's stream formats.

/** A piece of output. With a terminal, Docker sends everything as `stdout`. */
export interface OutputChunk {
  stream: 'stdout' | 'stderr';
  data: Uint8Array;
}

/** `events` and `pull` send one JSON value per line. */
export function jsonLines<T>(bytes: ReadableStream<Uint8Array>): ReadableStream<T> {
  return textLines(bytes).pipeThrough(new TransformStream({ transform: (line, controller) => controller.enqueue(JSON.parse(line)) }));
}

/** Leaves out empty lines. */
export function textLines(bytes: ReadableStream<Uint8Array>): ReadableStream<string> {
  const decoder = new TextDecoder();
  let rest = '';
  return bytes.pipeThrough(
    new TransformStream<Uint8Array, string>({
      transform(chunk, controller) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
        rest = lines.pop()!;
        for (const line of lines) if (line.trim()) controller.enqueue(line);
      },
      flush(controller) {
        if (rest.trim()) controller.enqueue(rest);
      },
    }),
  );
}

/** The output of `logs`, `attach` and `exec`. The content type says which of two formats it is in. */
export function outputChunks(bytes: ReadableStream<Uint8Array>, contentType: string | undefined): ReadableStream<OutputChunk> {
  const separate = contentType === 'application/vnd.docker.multiplexed-stream';
  return bytes.pipeThrough(separate ? splitOutput() : new TransformStream({ transform: (data, controller) => controller.enqueue({ stream: 'stdout', data }) }));
}

/**
 * Without a terminal, every piece of output starts with 8 bytes: the stream
 * (1 = stdout, 2 = stderr, 3 = an error in Docker itself), three zeros and the length.
 */
function splitOutput(): TransformStream<Uint8Array, OutputChunk> {
  const header = new Uint8Array(8);
  let headerBytes = 0;
  let remaining = 0;
  let problem = '';
  const decoder = new TextDecoder();
  return new TransformStream({
    transform(chunk, controller) {
      // Docker sends every line on its own. Lines that arrive together also leave together,
      // because handling each one separately would be slow.
      const merged = new Uint8Array(chunk.byteLength);
      let from = 0;
      let to = 0;
      let stream: OutputChunk['stream'] = 'stdout';
      const flush = () => {
        if (to > from) controller.enqueue({ stream, data: merged.subarray(from, to) });
        from = to;
      };
      while (chunk.byteLength > 0) {
        if (remaining === 0) {
          const part = chunk.subarray(0, 8 - headerBytes);
          header.set(part, headerBytes);
          headerBytes += part.byteLength;
          chunk = chunk.subarray(part.byteLength);
          if (headerBytes < 8) break;
          headerBytes = 0;
          remaining = new DataView(header.buffer).getUint32(4);
          continue;
        }
        const data = chunk.subarray(0, remaining);
        remaining -= data.byteLength;
        chunk = chunk.subarray(data.byteLength);
        if (header[0] === 3) {
          problem += decoder.decode(data, { stream: true });
          if (remaining === 0) throw new Error(problem);
          continue;
        }
        const source = header[0] === 2 ? 'stderr' : 'stdout';
        if (source !== stream) flush();
        stream = source;
        merged.set(data, to);
        to += data.byteLength;
      }
      flush();
    },
  });
}
