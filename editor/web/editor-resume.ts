import type { SuspendedOverlay } from './suspend-overlay.ts';

export const TOOLS_WAIT = 25_000;

// The engine and each workbench notify the tab on different ports. A running
// engine alone cannot say whether a project's Save command can reach its files.
export class EditorResume {
  readonly #mounted = new Map<Window, () => void>();
  readonly #pending = new Map<Window, symbol>();
  #reveal?: () => void;
  #deadline?: ReturnType<typeof setTimeout>;

  mount(view: Window, failed: () => void): void {
    this.#mounted.set(view, failed);
    view.addEventListener('pagehide', event => {
      if (!event.persisted && this.#mounted.get(view) === failed) this.unmount(view);
    });
  }

  unmount(view: Window): void {
    this.#mounted.delete(view);
    this.#finish(view);
  }

  reconnecting(view: Window): ((failed?: boolean) => void) | undefined {
    if (!this.#pending.has(view)) return;
    const restart = Symbol();
    this.#pending.set(view, restart);
    return failed => {
      if (this.#pending.get(view) !== restart) return;
      this.#finish(view);
      if (failed) this.#mounted.get(view)?.();
    };
  }

  deferClose(phase: string, overlay: SuspendedOverlay): boolean {
    if (phase === 'running' && this.#pending.size) {
      if (overlay.phase !== 'resuming') overlay.show({ phase: 'resuming' }, { progressOnly: true });
      this.#reveal = () => overlay.close();
      this.#deadline ??= setTimeout(() => {
        const missing = [...this.#pending.keys()];
        this.cancel();
        overlay.close();
        for (const view of missing) this.#mounted.get(view)?.();
      }, TOOLS_WAIT);
      return true;
    }
    // Another tab can request Suspend before all editors have reconnected.
    if (phase === 'suspending') this.#stopWaiting();
    else if (phase !== 'resuming') this.cancel();
    if (phase === 'suspended') {
      for (const view of this.#mounted.keys()) this.#pending.set(view, Symbol());
    }
    return false;
  }

  cancel(): void {
    this.#stopWaiting();
    this.#pending.clear();
  }

  #stopWaiting(): void {
    clearTimeout(this.#deadline);
    this.#deadline = undefined;
    this.#reveal = undefined;
  }

  #finish(view: Window): void {
    if (!this.#pending.delete(view) || this.#pending.size || !this.#reveal) return;
    const reveal = this.#reveal;
    this.cancel();
    reveal();
  }
}
