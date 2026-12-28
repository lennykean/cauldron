// A worker that puts what comes from the container into shared memory, for a worker that sleeps while it waits. See
// door.ts. It is alone with its ports, and does not look at the bytes.

import { IS_CLOSED, READ, REASON, RING_HEADER, RING_SIZE, TEXT, WRITTEN } from './ring.ts';

export interface PorterStart {
  /** From the door: bytes, and something else at the end. It gets back how many bytes have been taken. */
  output: MessagePort;
  /** The same for what programs say on their standard output and error. */
  errors: MessagePort | undefined;
  /** Gets that as text. */
  texts: MessagePort | undefined;
  /** What has come already. */
  first: Uint8Array | undefined;
  ring: SharedArrayBuffer;
}

self.onmessage = ({ data: { output, errors, texts, first, ring } }: MessageEvent<PorterStart>) => {
  const numbers = new Int32Array(ring, 0, RING_HEADER / 4);
  const memory = new Uint8Array(ring, RING_HEADER, RING_SIZE);

  const close = () => {
    Atomics.store(numbers, IS_CLOSED, 1);
    Atomics.notify(numbers, WRITTEN);
    output.close();
    self.close();
  };

  output.onmessage = ({ data }: MessageEvent<Uint8Array | string | null>) => {
    if (!(data instanceof Uint8Array)) {
      if (typeof data === 'string') {
        const reason = new TextEncoder().encode(data).subarray(0, RING_HEADER - TEXT);
        new Uint8Array(ring, TEXT).set(reason);
        Atomics.store(numbers, REASON, reason.length);
      }
      return close();
    }
    put(data);
    output.postMessage(data.length);
  };
  output.addEventListener('close', close);

  function put(data: Uint8Array): void {
    for (let done = 0; done < data.length; ) {
      const [written, read] = [Atomics.load(numbers, WRITTEN), Atomics.load(numbers, READ)];
      const room = RING_SIZE - ((written - read) >>> 0);
      if (!room) {
        // The other worker is busy, or may be gone. Then the browser ends this one.
        Atomics.wait(numbers, READ, read);
        continue;
      }
      const at = (written >>> 0) % RING_SIZE;
      const part = data.subarray(done, done + Math.min(room, RING_SIZE - at));
      memory.set(part, at);
      done += part.length;
      Atomics.store(numbers, WRITTEN, (written + part.length) | 0);
      Atomics.notify(numbers, WRITTEN);
    }
  }

  // For whoever looks for a fault. The person sees what an extension writes with `console.log` elsewhere.
  const decoder = new TextDecoder();
  if (errors) errors.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!(data instanceof Uint8Array)) return;
    texts?.postMessage(decoder.decode(data, { stream: true }));
    errors.postMessage(data.length);
  };
  if (first) put(first);
  self.postMessage('ready');
};
