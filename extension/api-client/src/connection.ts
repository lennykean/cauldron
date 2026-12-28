// The only thing the client needs from the place where containers run.
//
// Today that is the development proxy in front of a real Docker. Later it is wci.
// Both answer the same requests, so everything above this interface stays the same.

/** One request, with the same method, path and body as in Docker's API. */
export interface ApiRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
  /** Path and query, including the version: `/v1.45/containers/json?all=1`. */
  path: string;
  /** Names are in lower case. */
  headers?: Record<string, string>;
  /** JSON text. No endpoint in the first version takes any other body. */
  body?: string;
  /** Asks for a connection that goes both ways, for `attach` and `exec`. */
  upgrade?: boolean;
  /** Stops the request, also while its response is still arriving. */
  signal?: AbortSignal;
}

export interface ApiResponse {
  status: number;
  /** Names are in lower case. */
  headers: Record<string, string>;
  /** Arrives piece by piece. `logs`, `events` and `pull` can stay open for a long time. */
  body: ReadableStream<Uint8Array>;
  /**
   * Only there when an `upgrade` request succeeded: the data for the program's
   * standard input. Closing it ends the input, and output keeps arriving in `body`.
   */
  input?: WritableStream<Uint8Array>;
}

export interface Connection {
  /**
   * Resolves as soon as the status and headers are known, whatever the status is.
   * Rejects with a `ConnectionError` when there is no answer at all.
   */
  request(request: ApiRequest): Promise<ApiResponse>;
}

/** Nothing answered, or the connection broke before the answer was complete. */
export class ConnectionError extends Error {
  override name = 'ConnectionError';
}

/** A complete response with a JSON body. */
export function jsonResponse(status: number, value: unknown, headers: Record<string, string> = {}): ApiResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: streamOf(new TextEncoder().encode(JSON.stringify(value))),
  };
}

/** An error in Docker's format. */
export function errorResponse(status: number, message: string): ApiResponse {
  return jsonResponse(status, { message });
}

/** The message from an error in Docker's format, `{"message": "..."}`. */
export function messageIn(body: string): string | undefined {
  try {
    const { message } = JSON.parse(body);
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

export function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
