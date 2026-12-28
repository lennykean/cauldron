// The side of run-page.ts that runs in a worker of the page: Scry, and what a container sends to it.
import { Scry, type ScryEvent } from '../../src/scry.ts';

export interface Asked {
  /** The whole answer, as a program in a container gets it. */
  answer: string;
  events: ScryEvent[];
  milliseconds: number;
}

const scry = new Scry(null, { maxIndexBytes: 1 << 20 });

addEventListener('message', async ({ data: { id, request } }: MessageEvent<{ id: number; request: string }>) => {
  const start = performance.now();
  const events: ScryEvent[] = [];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const done = scry.handleConnection({
    readable: new Blob([request]).stream(),
    writable,
    destination: { port: 80 },
    onEvent: (event) => events.push(event),
  });
  const answer = await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  await done;
  postMessage({ id, answer, events, milliseconds: performance.now() - start } satisfies Asked & { id: number });
});
