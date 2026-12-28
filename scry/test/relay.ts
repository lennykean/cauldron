// Local WebSocket relay bridging plain byte-stream connections (either from local TCP
// listeners or from a --network none Docker container's stdio) to Scry in the Chrome worker.
// Never logs request or response contents.

import net from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  FRAME_DATA,
  FRAME_FIN,
  FRAME_OPEN,
  FRAME_RESET,
  FrameDecoder,
  encodeFrame,
} from '../src/protocol.ts';

export class ScryRelay {
  readonly #wss: WebSocketServer;
  #ws: WebSocket | undefined;
  #wsReadyResolve?: () => void;
  readonly #wsReady: Promise<void>;
  readonly #decoder = new FrameDecoder();

  // Mode A: direct stdio bridge to a --network none container's mux.py
  #containerStdin: Writable | undefined;

  // Mode B: local TCP sockets (for Node-side safety & speed tests)
  #nextTcpId = 100_000;
  readonly #tcpSockets = new Map<number, net.Socket>();
  readonly #tcpServers: net.Server[] = [];

  private constructor(wss: WebSocketServer) {
    this.#wss = wss;
    this.#wsReady = new Promise<void>((resolve) => {
      this.#wsReadyResolve = resolve;
    });

    this.#wss.on('connection', (ws) => {
      this.#ws = ws;
      this.#wsReadyResolve?.();
      this.#wsReadyResolve = undefined;

      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        const buf = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

        for (const frame of this.#decoder.push(buf)) {
          const sock = this.#tcpSockets.get(frame.connId);
          if (sock) {
            if (frame.type === FRAME_DATA) {
              if (!sock.destroyed) sock.write(frame.payload);
            } else if (frame.type === FRAME_FIN) {
              if (!sock.destroyed) sock.end();
              this.#tcpSockets.delete(frame.connId);
            } else if (frame.type === FRAME_RESET) {
              sock.destroy();
              this.#tcpSockets.delete(frame.connId);
            }
          } else if (this.#containerStdin && !this.#containerStdin.destroyed) {
            this.#containerStdin.write(encodeFrame(frame.type, frame.connId, frame.payload));
          }
        }
      });

      ws.on('close', () => {
        for (const [, sock] of this.#tcpSockets) sock.destroy();
        this.#tcpSockets.clear();
      });
    });
  }

  static async start(): Promise<ScryRelay> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    return new ScryRelay(wss);
  }

  get wsUrl(): string {
    const addr = this.#wss.address();
    if (!addr || typeof addr === 'string') throw new Error('Relay has no TCP port');
    return `ws://127.0.0.1:${addr.port}`;
  }

  async waitForWorker(timeoutMs = 15_000): Promise<void> {
    await Promise.race([
      this.#wsReady,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for Scry worker WebSocket')), timeoutMs)),
    ]);
  }

  /**
   * Attaches a --network none container's stdin/stdout binary frame stream directly to the worker.
   */
  attachContainer(stdin: Writable, stdout: Readable): void {
    this.#containerStdin = stdin;
    const decoder = new FrameDecoder();
    stdout.on('data', (chunk: Buffer) => {
      const ws = this.#ws;
      if (!ws || ws.readyState !== 1) return;
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (const frame of decoder.push(bytes)) {
        ws.send(encodeFrame(frame.type, frame.connId, frame.payload));
      }
    });
  }

  detachContainer(): void {
    this.#containerStdin = undefined;
  }

  /**
   * Opens a local TCP listener on 127.0.0.1:0 that forwards every raw connection into Scry
   * with the specified logical destination port (e.g. 80 for HTTP/Scry, 443 for direct HTTPS test).
   */
  async listenLocalTcp(logicalPort: number): Promise<number> {
    const server = net.createServer((sock) => {
      const ws = this.#ws;
      if (!ws || ws.readyState !== 1) {
        sock.destroy();
        return;
      }
      const connId = this.#nextTcpId++;
      this.#tcpSockets.set(connId, sock);

      const meta = new TextEncoder().encode(JSON.stringify({ port: logicalPort }));
      ws.send(encodeFrame(FRAME_OPEN, connId, meta));

      sock.on('data', (chunk: Buffer) => {
        if (ws.readyState === 1) {
          ws.send(encodeFrame(FRAME_DATA, connId, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
        }
      });
      sock.on('end', () => {
        if (ws.readyState === 1) ws.send(encodeFrame(FRAME_FIN, connId));
      });
      sock.on('error', () => {
        if (ws.readyState === 1) ws.send(encodeFrame(FRAME_RESET, connId));
        this.#tcpSockets.delete(connId);
      });
      sock.on('close', () => {
        // The program has gone first, and nobody takes what is still on its way to it.
        if (this.#tcpSockets.delete(connId) && ws.readyState === 1) ws.send(encodeFrame(FRAME_RESET, connId));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    this.#tcpServers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('TCP listener failed');
    return addr.port;
  }

  async close(): Promise<void> {
    this.#containerStdin = undefined;
    for (const [, sock] of this.#tcpSockets) sock.destroy();
    this.#tcpSockets.clear();
    for (const srv of this.#tcpServers) {
      srv.close();
    }
    this.#ws?.close();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
  }
}
