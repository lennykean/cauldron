// Downloads a blob, and goes on where it stopped if the connection breaks.

import { type Headers, isBusy, pause, REQUEST, timeToWait, unreachable } from './registry.ts';
import type { Fetch } from './local-registry.ts';
import { ImageError } from '../types.ts';

export interface Download {
  url: string;
  headers: Headers;
  /** What the manifest says. */
  size: number;
}

/** How often to try again without getting any further. */
const ATTEMPTS = 6;
/** A connection where nothing arrives for so long is broken. */
const SILENCE = 30_000;

/**
 * Yields the blob piece by piece. `authorize` returns new headers for a registry that answered with
 * this challenge, or null if there are none.
 */
export async function* download(
  { url, headers, size }: Download,
  authorize: (headers: Headers, challenge: string) => Promise<Headers | null>,
  signal: AbortSignal,
  ask: Fetch = fetch,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  let done = 0;
  let attempt = 0;
  let refusals = 0;
  while (true) {
    let wait = 0;
    let problem: unknown;
    const watch = watchSilence(signal);
    try {
      const response = await ask(url, {
        ...REQUEST,
        headers: done > 0 ? { ...headers, range: `bytes=${done}-` } : headers,
        signal: watch.signal,
      });
      const { status } = response;
      if (status === 200 || status === 206) {
        // Some only send everything again. The bytes are the same, so what is here already is skipped.
        let position = 0;
        if (status === 206) {
          try {
            position = startOf(response);
            if (position > done) throw new Error('the registry sent another part than the one it was asked for');
          } catch (error) {
            await response.body?.cancel();
            throw error;
          }
        }
        for await (const piece of response.body as ReadableStream<Uint8Array<ArrayBuffer>>) {
          watch.touch();
          const known = done - position;
          position += piece.length;
          if (known >= piece.length) continue;
          const news = known > 0 ? piece.slice(known) : piece;
          done += news.length;
          attempt = 0;
          if (done > size) throw new ImageError('failed', `${url} has more bytes than its manifest says`);
          yield news;
          watch.touch();
        }
        if (done === size) return;
        problem = new Error(`the connection ended after ${done} of ${size} bytes`);
      } else {
        await response.body?.cancel();
        if (status === 401 && ++refusals <= 3) {
          const fresh = await authorize(headers, response.headers.get('www-authenticate') ?? '');
          if (fresh) {
            headers = fresh;
            continue;
          }
        }
        if (!isBusy(response)) throw new ImageError('failed', `received unexpected HTTP status: ${status} ${response.statusText} for ${url}`);
        wait = timeToWait(response);
        problem = new Error(`it answers with status ${status}`);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ImageError) throw error;
      problem = error;
    } finally {
      watch.stop();
    }
    if (++attempt === ATTEMPTS) throw unreachable(url, problem);
    await pause(attempt, signal, Math.min(wait, 60_000));
  }
}

/** Where the answer to a request for a part begins. */
function startOf(response: Response): number {
  const start = /^bytes (\d+)-/.exec(response.headers.get('content-range') ?? '')?.[1];
  if (start === undefined) throw new Error('the registry does not say which part it sends');
  return Number(start);
}

/** Its signal also ends the request when nothing has arrived for too long. */
function watchSilence(signal: AbortSignal) {
  const silence = new AbortController();
  let last = performance.now();
  const timer = setInterval(() => {
    if (performance.now() - last > SILENCE) silence.abort(new Error(`nothing arrived for ${SILENCE / 1000} seconds`));
  }, SILENCE / 10);
  return {
    signal: AbortSignal.any([signal, silence.signal]),
    touch: () => void (last = performance.now()),
    stop: () => clearInterval(timer),
  };
}
