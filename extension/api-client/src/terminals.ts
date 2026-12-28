import { path, type Abortable, type Api } from './api.ts';
import { jsonLines } from './streams.ts';
import type { NewTerminal, Terminal, TerminalSession } from './terminal-types.ts';

/** Terminals that stay when nobody looks at them. Any number of clients can attach to one, now and later. */
export class Terminals {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** The oldest one first. */
  list(options: Abortable = {}): Promise<Terminal[]> {
    return this.#api.json('GET', '/terminals', options);
  }

  /** The complete list now, and again after each change. */
  async follow({ signal }: Abortable = {}): Promise<ReadableStream<Terminal[]>> {
    const { body } = await this.#api.send('GET', '/terminals', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /** Returns its ID. The program starts when the first client attaches. */
  async create({ signal, ...terminal }: NewTerminal & Abortable): Promise<string> {
    const { Id } = await this.#api.json<{ Id: string }>('POST', '/terminals', { body: terminal, signal });
    return Id;
  }

  /** The program gets the size of this client. Fails if the program does not start. */
  async attach(id: string, { size, signal }: { size?: { width: number; height: number } } & Abortable = {}): Promise<TerminalSession> {
    const query = { w: size?.width, h: size?.height };
    const { body, input } = await this.#api.send('POST', path`/terminals/${id}/attach`, { query, upgrade: true, signal });
    if (!input) throw new Error('The connection does not go both ways');
    return { output: body, input };
  }

  /** Null removes a label. Those that are not here stay as they are. */
  label(id: string, labels: Record<string, string | null>, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/terminals/${id}`, { body: { labels }, ...options });
  }

  /** Closes the terminal, and ends its program. */
  remove(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/terminals/${id}`, options);
  }
}
