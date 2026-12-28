// The base of all handles: things that stay open and call back when something happens to them. HandleWrap in Node.

import { AsyncWrap } from './async.ts';
import { symbols } from './environment.ts';
import { Keeper, whenClosed } from './loop.ts';
import { callBack } from './requests.ts';

const onClose = symbols.handle_onclose!;

/** The base of all handles. */
export class HandleWrap extends AsyncWrap {
  readonly #keeper = new Keeper();
  #isOpen = true;

  // These two also work with message ports. `lib/` gives them other parents, so they lose the methods of this class.
  static setActive(handle: HandleWrap, isActive: boolean): void {
    handle.#keeper.setActive(isActive && handle.#isOpen);
  }

  static isOpen(handle: HandleWrap): boolean {
    return handle.#isOpen;
  }

  protected setActive(isActive: boolean): void {
    HandleWrap.setActive(this, isActive);
  }

  /** What a kind of handle has to do before it is gone. */
  protected release?(): void;

  protected get isOpen(): boolean {
    return this.#isOpen;
  }

  close(callback?: unknown): void {
    if (!this.#isOpen) return;
    this.release?.();
    this.#keeper.setActive(false);
    this.#isOpen = false;
    if (typeof callback === 'function') (this as any)[onClose] = callback;
    whenClosed(() => {
      if (onClose in this) callBack(this, onClose);
    });
  }

  ref(): void {
    this.#keeper.setRef(true);
  }

  unref(): void {
    this.#keeper.setRef(false);
  }

  hasRef(): boolean {
    return this.#isOpen && this.#keeper.hasRef;
  }
}
