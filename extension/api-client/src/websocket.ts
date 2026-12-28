import { ConnectionError, errorResponse, messageIn, type ApiRequest, type ApiResponse, type Connection } from './connection.ts';
import { MessageConnection, webSocketChannel } from './messages.ts';

/** The name of the message format, for the WebSocket handshake. */
export const CHANNEL_PROTOCOL = 'cauldron.v1';
export const CHANNEL_PATH = '/cauldron/v1/channel';

/**
 * A connection to the development proxy. It opens its WebSocket with the first request,
 * and opens a new one when a request arrives after the old one closed.
 */
export class WebSocketConnection implements Connection {
  readonly #address: string;
  readonly #token: string;
  #opened: Promise<Connection> | undefined;

  /** `address` looks like `http://127.0.0.1:23750`. */
  constructor(address: string, token: string) {
    this.#address = address;
    this.#token = token;
  }

  async request(request: ApiRequest): Promise<ApiResponse> {
    this.#opened ??= this.#open();
    const connection = await abortable(this.#opened, request.signal);
    return connection.request(request);
  }

  async #open(): Promise<Connection> {
    // A browser cannot add headers to a WebSocket, so the token travels as a protocol name.
    const socket = new WebSocket(this.#address.replace(/^http/, 'ws') + CHANNEL_PATH, [CHANNEL_PROTOCOL, `token.${this.#token}`]);
    socket.addEventListener('close', () => (this.#opened = undefined));
    const connection = new MessageConnection(webSocketChannel(socket));
    const open = await new Promise<boolean>((resolve) => {
      socket.addEventListener('open', () => resolve(true));
      socket.addEventListener('close', () => resolve(false));
    });
    if (open) return connection;

    // A browser does not say why a WebSocket failed. A normal request does.
    let answer: Response;
    try {
      answer = await fetch(`${this.#address}/_ping`, { headers: { Authorization: `Bearer ${this.#token}` } });
    } catch (cause) {
      throw new ConnectionError(`Cannot connect to ${this.#address}`, { cause });
    }
    const text = await answer.text();
    if (answer.ok) throw new ConnectionError(`${this.#address} does not accept WebSockets`);
    return { request: async () => errorResponse(answer.status, messageIn(text) ?? answer.statusText) };
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
