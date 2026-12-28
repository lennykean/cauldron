// What people have done last in this page. A dialog that opens by itself needs it, so that it takes nothing that was
// meant for something else, and nobody else gets what is meant for the dialog.

/**
 * For so long after a click in a frame, Chromium lets the frame take the keyboard, whatever is open in front of it. An
 * app in a preview could read a password in that way. In milliseconds, with a bit more to be sure.
 */
const FRAME_CAN_TAKE = 5200;

export class LastInput {
  key = -Infinity;
  #press = -Infinity;
  #isInFrame = false;
  #lastInFrame = -Infinity;

  constructor(signal: AbortSignal) {
    const always = { capture: true, passive: true, signal };
    addEventListener('keydown', () => (this.key = performance.now()), always);
    addEventListener('pointerdown', () => (this.#press = performance.now()), always);
    // What happens in the frame does not get here, only that the keyboard has gone there and comes back.
    for (const type of ['blur', 'focus', 'focusin', 'focusout']) addEventListener(type, () => this.#noteFrame(), always);
  }

  /** In milliseconds. */
  get age(): number {
    return performance.now() - Math.max(this.key, this.#press);
  }

  /** From then on, no frame can take the keyboard by itself. */
  get isSafeAt(): number {
    this.#noteFrame();
    return this.#lastInFrame + FRAME_CAN_TAKE;
  }

  #noteFrame(): void {
    const wasInFrame = this.#isInFrame;
    this.#isInFrame = document.activeElement instanceof HTMLIFrameElement;
    if (wasInFrame || this.#isInFrame) this.#lastInFrame = performance.now();
  }
}
