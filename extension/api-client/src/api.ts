// Sends requests and reads answers. Docker's API and Cauldron's additions share this.

import { messageIn, type ApiRequest, type ApiResponse, type Connection } from './connection.ts';
import type { Filters } from './types.ts';

/** Docker refused a request. The message comes from Docker. */
export class ApiError extends Error {
  override name = 'ApiError';
  /** The HTTP status. 404 means that there is no such object, and 409 that its state does not allow this. */
  readonly status: number;
  /** What else the answer says. Only some of Cauldron's own requests say more than the message. */
  readonly details: Record<string, unknown>;

  /** As for errors of Node, for example `ECONNREFUSED`. */
  get code(): string | undefined {
    return typeof this.details.code === 'string' ? this.details.code : undefined;
  }

  constructor(status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * There is no such request in this engine, or its machine cannot do it yet. wci then answers 501.
 * Docker and the development proxy answer 404, as if a container was missing.
 */
export function isUnsupported(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 501 || (error.status === 404 && /^page not found$|is not part of the .*API/.test(error.message));
}

export interface Abortable {
  signal?: AbortSignal;
}

export interface SendOptions extends Abortable {
  query?: Record<string, string | number | boolean | Filters | undefined>;
  body?: object;
  upgrade?: boolean;
}

export class Api {
  readonly #connection: Connection;
  readonly #prefix: string;

  /** `prefix` is in front of every path, for example `/v1.45`. */
  constructor(connection: Connection, prefix: string) {
    this.#connection = connection;
    this.#prefix = prefix;
  }

  /** Throws an `ApiError` unless Docker accepts the request. */
  async send(method: ApiRequest['method'], path: string, { query = {}, body, upgrade, signal }: SendOptions = {}): Promise<ApiResponse> {
    const parameters = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined) continue;
      parameters.set(name, typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? String(Number(value)) : String(value));
    }
    const response = await this.#connection.request({
      method,
      path: `${this.#prefix}${path}${parameters.size > 0 ? `?${parameters}` : ''}`,
      headers: body && { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      upgrade,
      signal,
    });
    if (response.status >= 400) {
      const text = await new Response(response.body as ReadableStream<Uint8Array<ArrayBuffer>>).text();
      const message = messageIn(text);
      if (message !== undefined) throw new ApiError(response.status, message, JSON.parse(text));
      throw new ApiError(response.status, text.trim() || `Docker answered with status ${response.status}`);
    }
    return response;
  }

  async json<T>(method: ApiRequest['method'], path: string, options?: SendOptions): Promise<T> {
    const { body } = await this.send(method, path, options);
    return new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).json();
  }

  /** For requests that have nothing to say. Status 304 means that there was nothing to do. */
  async done(method: ApiRequest['method'], path: string, options?: SendOptions): Promise<void> {
    const { body } = await this.send(method, path, options);
    for await (const _ of body);
  }
}

/** Fills values into a path. */
export function path(strings: TemplateStringsArray, ...values: string[]): string {
  return String.raw({ raw: strings }, ...values.map(encodeURIComponent));
}
