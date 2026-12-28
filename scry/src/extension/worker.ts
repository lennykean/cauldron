// Dedicated Web Worker running Scry inside the Manifest V3 Chrome extension.
// Accepts plain byte-stream connections via Scry.handleConnection(), and supports
// connecting to a local WebSocket relay for container/automated testing.
// Never logs request or response contents.

import {
  FRAME_DATA,
  FRAME_FIN,
  FRAME_OPEN,
  FRAME_RESET,
  FrameDecoder,
  encodeFrame,
} from '../protocol.ts';
import { Scry, type ScryEvent } from '../scry.ts';
import { ServiceWorkerHelper } from './helper.ts';

const events: ScryEvent[] = [];
const scry = new Scry(new ServiceWorkerHelper(), {
  onEvent(ev) {
    events.push(ev);
    if (events.length > 500) events.shift();
  },
});

let activeWs: WebSocket | undefined;

interface ActiveStream {
  controller?: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
  /** The program is gone. */
  isBroken?: boolean;
}

function connectRelay(
  wsUrl: string,
  config?: { allowAllLocal?: boolean; allowLocalHosts?: string[]; npmHosts?: string[] },
): Promise<void> {
  if (activeWs) {
    activeWs.close();
    activeWs = undefined;
  }
  if (config) {
    scry.setAddressPolicy({
      allowAllLocal: config.allowAllLocal,
      allowLocalHosts: config.allowLocalHosts ? new Set(config.allowLocalHosts.map((h) => h.toLowerCase())) : undefined,
    });
  }

  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    activeWs = ws;

    const decoder = new FrameDecoder();
    const streams = new Map<number, ActiveStream>();

    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });

    ws.addEventListener('close', () => {
      for (const [, st] of streams) {
        if (!st.closed) {
          st.closed = true;
          try { st.controller?.close(); } catch {}
        }
      }
      streams.clear();
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      const raw = new Uint8Array(event.data as ArrayBuffer);
      for (const frame of decoder.push(raw)) {
        if (frame.type === FRAME_OPEN) {
          let destination: { host?: string; port?: number } | undefined;
          if (frame.payload.length > 0) {
            try {
              destination = JSON.parse(new TextDecoder().decode(frame.payload)) as { host?: string; port?: number };
            } catch {
              destination = undefined;
            }
          }

          const state: ActiveStream = { closed: false };
          streams.set(frame.connId, state);

          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              state.controller = controller;
            },
            cancel() {
              state.closed = true;
              streams.delete(frame.connId);
            },
          });

          const writable = new WritableStream<Uint8Array>({
            write(chunk) {
              if (ws.readyState !== WebSocket.OPEN || state.isBroken) throw new Error('Relay closed');
              // Send in <= 64 KiB frames to avoid huge single WebSocket allocations.
              for (let off = 0; off < chunk.length; off += 65536) {
                const slice = chunk.subarray(off, Math.min(off + 65536, chunk.length));
                ws.send(encodeFrame(FRAME_DATA, frame.connId, slice));
              }
            },
            close() {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(encodeFrame(FRAME_FIN, frame.connId));
              }
              streams.delete(frame.connId);
            },
            abort() {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(encodeFrame(FRAME_RESET, frame.connId));
              }
              streams.delete(frame.connId);
            },
          });

          void scry.handleConnection({ readable, writable, destination });
        } else if (frame.type === FRAME_DATA) {
          const st = streams.get(frame.connId);
          if (st && !st.closed) {
            try { st.controller?.enqueue(frame.payload); } catch {}
          }
        } else if (frame.type === FRAME_FIN) {
          const st = streams.get(frame.connId);
          if (st && !st.closed) {
            st.closed = true;
            try { st.controller?.close(); } catch {}
          }
        } else if (frame.type === FRAME_RESET) {
          const st = streams.get(frame.connId);
          if (st) st.isBroken = true;
          if (st && !st.closed) {
            st.closed = true;
            try { st.controller?.error(new Error('Connection reset')); } catch {}
          }
          streams.delete(frame.connId);
        }
      }
    });
  });
}

function setPolicy(config: { allowAllLocal?: boolean; allowLocalHosts?: string[] }): void {
  scry.setAddressPolicy({
    allowAllLocal: config.allowAllLocal,
    allowLocalHosts: config.allowLocalHosts ? new Set(config.allowLocalHosts.map((h) => h.toLowerCase())) : undefined,
  });
}

function drainEvents(): ScryEvent[] {
  return events.splice(0);
}

// Expose control API on worker globalThis for tests and wci integration.
Object.assign(globalThis, {
  scryReady: true,
  scry,
  scryConnectRelay: connectRelay,
  scrySetPolicy: setPolicy,
  scryDrainEvents: drainEvents,
});
