// `internalBinding('js_stream')`: a stream whose other side is JavaScript. With it, TLS can run through a stream that a
// program has made itself, such as a tunnel through a proxy.

import { callBack } from '../requests.ts';
import { type Done, EOF, ShutdownWrap, StreamBase, WriteWrap } from '../stream-base.ts';
import { bytesOf } from '../text.ts';
import { asBuffer } from './buffer.ts';

const EPROTO = -71;

export class JSStream extends StreamBase {
  readonly #waiting = new WeakMap<object, Done>();

  constructor() {
    super('JSSTREAM');
  }

  get fd(): number {
    return -1;
  }

  #ask(name: string, ...args: unknown[]): number {
    const answer = callBack(this as any, name, ...args);
    return typeof answer === 'number' ? answer : EPROTO;
  }

  readStart(): number { return this.#ask('onreadstart'); }
  readStop(): number { return this.#ask('onreadstop'); }

  protected override get isEnding(): boolean {
    return callBack(this as any, 'isClosing') === true;
  }

  protected accept(data: Uint8Array, done: Done): number {
    const request = new WriteWrap();
    this.#waiting.set(request, done);
    // Another stream may use this memory again.
    return this.#ask('onwrite', request, [asBuffer(data.slice())]) || 1;
  }

  protected finish(done: Done): number {
    const request = new ShutdownWrap();
    this.#waiting.set(request, done);
    return this.#ask('onshutdown', request);
  }

  finishWrite(request: object, status: number): void {
    const done = this.#waiting.get(request);
    this.#waiting.delete(request);
    done?.(status);
  }

  finishShutdown(request: object, status: number): void {
    this.finishWrite(request, status);
  }

  readBuffer(data: ArrayBufferView): void {
    const bytes = bytesOf(data);
    let size;
    for (let at = 0; at < bytes.length; at += size) {
      size = Math.min(this.mostAtOnce, bytes.length - at);
      this.deliver(bytes.subarray(at, at + size));
    }
  }

  emitEOF(): void {
    this.deliverEnd(EOF);
  }
}

export const makeJsStream = () => ({ JSStream });
