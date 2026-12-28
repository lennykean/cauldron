// Remembers where event streams stopped, for app previews. When an app ends a stream, the browser
// connects again and sends `Last-Event-ID`, but it hides that header from service workers.

/** Streams that nobody continues are forgotten when there are more than this. */
const MAX_ENDED = 100;

export class EventIds {
  /** By page and address. */
  readonly #ended = new Map<string, string>();

  /** The last event that this page got from this address, if the app has ended that stream. Forgets it. */
  take(key: string): string | null {
    const id = this.#ended.get(key) ?? null;
    this.#ended.delete(key);
    return id;
  }

  /** Watches a stream on its way to the page. */
  watch(key: string, stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = stream.getReader();
    const ids = new IdReader();
    const end = () => {
      ids.end();
      if (!ids.last) return;
      this.#ended.set(key, ids.last);
      if (this.#ended.size > MAX_ENDED) this.#ended.delete(this.#ended.keys().next().value!);
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) {
            ids.read(value);
            return controller.enqueue(value);
          }
          end();
          controller.close();
        } catch (error) {
          end();
          controller.error(error);
        }
      },
      // The page does not want it any more, so it does not come back.
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
  }
}

/** Finds the `id:` lines. An ID counts from the empty line on that ends its event. */
class IdReader {
  last = '';
  #next: string | null = null;
  /** The start of a line whose end has not arrived. */
  #rest = '';

  read(bytes: Uint8Array): void {
    let text = '';
    for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
    this.#read(this.#rest + text);
  }

  /** Nothing more comes, so a last \r was the end of its line. */
  end(): void {
    if (this.#rest.endsWith('\r')) this.#read(`${this.#rest}\n`);
  }

  #read(text: string): void {
    // A line can end with \r\n, \n or \r. After a \r at the end of the bytes, the \n can still come.
    const lines = text.split(/\r\n|\n|\r(?!$)/);
    // Data can be long, but nobody needs it here.
    this.#rest = lines.pop()!.slice(0, 4096);
    for (const line of lines) {
      const [, id] = /^id(?:: ?(.*))?$/.exec(line) ?? [];
      if (line === '' && this.#next !== null) this.last = this.#next;
      else if (/^id(:|$)/.test(line) && !line.includes('\0')) this.#next = id ?? '';
    }
  }
}
