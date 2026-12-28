import type { Abortable, Api } from './api.ts';
import type { ProjectOperation } from './project-types.ts';
import { jsonLines } from './streams.ts';

/**
 * A part of wci that changes things with operations. An operation goes on in wci when the client
 * stops reading, and others can read along with `follow`. Only `interrupt` ends it early.
 */
export class Operations<Event> {
  readonly #api: Api;
  readonly #path: string;

  constructor(api: Api, path: string) {
    this.#api = api;
    this.#path = path;
  }

  /** Those that go on, and the last ones that have ended. The newest is the last one. */
  operations(options: Abortable = {}): Promise<ProjectOperation[]> {
    return this.#api.json('GET', `${this.#path}/operations`, options);
  }

  /** Everything that has happened in it, and then what happens. `tail` is how many lines of output each container starts with. */
  async follow(operation: string, { tail, signal }: { tail?: number } & Abortable = {}): Promise<ReadableStream<Event>> {
    const { body } = await this.#api.send('GET', this.#one(operation), { query: { tail }, signal });
    return jsonLines(body);
  }

  /** What Ctrl+C does. For `up` with output, the first time stops the containers, and the second time kills them. */
  interrupt(operation: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', `${this.#one(operation)}/interrupt`, options);
  }

  answer(operation: string, question: number, yes: boolean, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', `${this.#one(operation)}/answer`, { body: { question, yes }, ...options });
  }

  #one(operation: string): string {
    return `${this.#path}/operations/${encodeURIComponent(operation)}`;
  }
}
