// The Model Context Protocol, as far as a server needs it: tools that the client calls, and news for
// it. It is JSON-RPC 2.0, over a WebSocket or over HTTP. https://modelcontextprotocol.io/specification

import type { ServerRequest } from '../../../machine/src/http-server.ts';
import { valueOf } from '../../../machine/src/http.ts';
import type { WebSocketConnection } from '../../../machine/src/websocket.ts';

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export const texts = (...all: string[]): Content[] => all.map((text) => ({ type: 'text', text }));

export interface Tool {
  name: string;
  /** What people see when it is used. */
  title?: string;
  /** For the model. Without one, only the program itself uses the tool. */
  description?: string;
  /** It only looks. Harnesses ask less for these. */
  isReading?: boolean;
  /** It shows something of what the person sees, or shows them something. */
  isSight?: boolean;
  /** JSON Schema of an object, without its `type`. */
  input: Record<string, unknown>;
  /** If it fails, the client gets the message of the error. */
  call(input: Record<string, unknown>, signal: AbortSignal): Promise<Content[] | string>;
}

export interface Client {
  name: string;
  version: string;
}

export interface McpOptions {
  name: string;
  version: string;
  tools: readonly Tool[];
  /** What the model should know about the tools together. */
  instructions?: string;
  /** Comes before each call. If it rejects, the client gets the message in place of an answer. */
  mayCall?(tool: Tool): Promise<void>;
  /** Somebody has connected. */
  onClient?(client: Client): void;
  /** Something that the client tells, without waiting for an answer. */
  onNotification?(method: string, params: Record<string, unknown>): void;
  /** Somebody listens to news now. Returns what to do at the end. */
  onOpen?(): () => void;
}

interface Message {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

const LATEST = '2025-11-25';
const STREAM = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
/** Says something in a stream that waits, before anybody gives up. In milliseconds. */
const STILL_THERE = 15_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class McpServer {
  readonly #options: McpOptions;
  /** The calls that go on, by their number, so that the client can cancel them. */
  readonly #calls = new Map<string | number, AbortController>();
  /** Where news go. A client over HTTP opens these for that, and one over a WebSocket has one anyway. */
  readonly #listeners = new Set<(message: Message) => void>();

  constructor(options: McpOptions) {
    this.#options = options;
  }

  /** Tells all clients something. */
  notify(method: string, params: Record<string, unknown>): void {
    for (const send of this.#listeners) send({ jsonrpc: '2.0', method, params });
  }

  /** Talks to a client over this WebSocket until its end. */
  useSocket(socket: WebSocketConnection, onEnd = () => {}): void {
    const send = (message: Message) => void socket.send(JSON.stringify(message));
    const gone = new AbortController();
    const end = this.#listen(send);
    socket.listen({
      onMessage: (data) => {
        const message = JSON.parse(typeof data === 'string' ? data : decoder.decode(data)) as Message;
        // Others are not to wait for a tool that takes long.
        void this.#answer(message, gone.signal).then((answer) => answer && send(answer));
      },
      onClose: () => {
        end();
        gone.abort();
        onEnd();
      },
    });
  }

  #listen(send: (message: Message) => void): () => void {
    this.#listeners.add(send);
    const end = this.#options.onOpen?.();
    return () => {
      this.#listeners.delete(send);
      end?.();
    };
  }

  /** The same over HTTP: requests with POST, and news as the answer to a GET that never ends. */
  async answerRequest({ method, headers, body, signal }: ServerRequest): Promise<Response> {
    if (method === 'GET' && takesStream(headers)) return this.#stream();
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST, DELETE' } });
    const message = JSON.parse(decoder.decode(body)) as Message;
    // A person can think about it for longer than a client waits for the first byte.
    if (message.method === 'tools/call' && takesStream(headers)) return this.#streamAnswer(this.#answer(message, signal));
    const answer = await this.#answer(message, signal);
    return answer ? Response.json(answer) : new Response(null, { status: 202 });
  }

  #streamAnswer(answer: Promise<Message | undefined>): Response {
    let clock: ReturnType<typeof setInterval>;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async start(controller) {
        const say = (text: string) => controller.enqueue(encoder.encode(text));
        say(': \n\n');
        clock = setInterval(() => say(': \n\n'), STILL_THERE);
        void answer.then((message) => {
          clearInterval(clock);
          try {
            say(eventOf(message!));
            controller.close();
          } catch {
            // The client has gone.
          }
        });
      },
      cancel: () => clearInterval(clock),
    });
    return new Response(stream, { headers: STREAM });
  }

  #stream(): Response {
    let end = () => {};
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: (controller) => {
        end = this.#listen((message) => controller.enqueue(encoder.encode(eventOf(message))));
      },
      cancel: () => end(),
    });
    return new Response(stream, { headers: STREAM });
  }

  async #answer({ id, method, params = {} }: Message, gone: AbortSignal): Promise<Message | undefined> {
    // An answer to something that we never ask.
    if (method === undefined) return undefined;
    if (id === undefined) {
      if (method === 'notifications/cancelled') this.#calls.get(params.requestId as string | number)?.abort();
      else this.#options.onNotification?.(method, params);
      return undefined;
    }
    const call = new AbortController();
    this.#calls.set(id, call);
    try {
      return { jsonrpc: '2.0', id, result: await this.#run(method, params, AbortSignal.any([gone, call.signal])) };
    } catch (error) {
      const code = error instanceof UnknownError ? error.code : -32603;
      return { jsonrpc: '2.0', id, error: { code, message: messageOf(error) } };
    } finally {
      this.#calls.delete(id);
    }
  }

  async #run(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const { name, version, instructions, tools, onClient } = this.#options;
    switch (method) {
      case 'initialize':
        onClient?.(params.clientInfo as Client);
        return { protocolVersion: params.protocolVersion ?? LATEST, capabilities: { tools: {} }, serverInfo: { name, version }, instructions };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: tools.map(describe) };
      case 'tools/call': {
        const tool = tools.find(({ name }) => name === params.name);
        if (!tool) throw new UnknownError(-32602, `There is no tool ${params.name}`);
        try {
          await this.#options.mayCall?.(tool);
          const result = await tool.call((params.arguments ?? {}) as Record<string, unknown>, signal);
          return { content: typeof result === 'string' ? texts(result) : result };
        } catch (error) {
          return { content: texts(messageOf(error)), isError: true };
        }
      }
      default:
        throw new UnknownError(-32601, `There is no method ${method}`);
    }
  }
}

function describe({ name, title, description, isReading, input }: Tool): object {
  return {
    name,
    title,
    description,
    inputSchema: { type: 'object', ...input },
    annotations: { title, readOnlyHint: isReading, openWorldHint: false },
    // Claude Code otherwise only knows the names, and has to search for the rest.
    _meta: { 'anthropic/alwaysLoad': true },
  };
}

class UnknownError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const takesStream = (headers: ServerRequest['headers']) => /\btext\/event-stream\b/.test(valueOf(headers, 'accept') ?? '');
const eventOf = (message: Message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
