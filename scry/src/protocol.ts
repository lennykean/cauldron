// Minimal 9-byte binary framing for multiplexing plain byte-stream connections
// between the --network none test container, host relay, and extension worker.
//
// Frame: [type: u8][connId: u32 BE][length: u32 BE][payload: length bytes]

export const FRAME_OPEN = 1;
export const FRAME_DATA = 2;
export const FRAME_FIN = 3;
export const FRAME_RESET = 4;

export interface Frame {
  type: number;
  connId: number;
  payload: Uint8Array<ArrayBuffer>;
}

export function encodeFrame(type: number, connId: number, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = payload?.length ?? 0;
  const out = new Uint8Array(9 + len);
  const view = new DataView(out.buffer);
  out[0] = type;
  view.setUint32(1, connId, false);
  view.setUint32(5, len, false);
  if (payload && len > 0) out.set(payload, 9);
  return out;
}

export class FrameDecoder {
  #buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    if (chunk.length === 0) return [];
    if (this.#buf.length === 0) {
      this.#buf = new Uint8Array(chunk);
    } else {
      const joined = new Uint8Array(this.#buf.length + chunk.length);
      joined.set(this.#buf);
      joined.set(chunk, this.#buf.length);
      this.#buf = joined;
    }

    const frames: Frame[] = [];
    let offset = 0;
    while (this.#buf.length - offset >= 9) {
      const view = new DataView(this.#buf.buffer, this.#buf.byteOffset + offset, 9);
      const type = this.#buf[offset]!;
      const connId = view.getUint32(1, false);
      const len = view.getUint32(5, false);
      if (this.#buf.length - offset < 9 + len) break;
      const payload = new Uint8Array(this.#buf.subarray(offset + 9, offset + 9 + len));
      frames.push({ type, connId, payload });
      offset += 9 + len;
    }
    if (offset > 0) {
      this.#buf = new Uint8Array(this.#buf.subarray(offset));
    }
    return frames;
  }
}
