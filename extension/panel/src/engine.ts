// Opening a view only asks for a startup decision. Offscreen creation belongs to the service worker.
import { browser } from 'wxt/browser';
import { EngineLink, type EngineEvents } from '../../../editor/web/engine.ts';
import type { ReconcileResult } from './background-controller.ts';
import { FOLDER } from './environment.ts';

export { FOLDER };

export const openEngine = (events: EngineEvents): EngineLink => new OffscreenEngine(events);

export async function reconcile(): Promise<ReconcileResult> {
  const response = await browser.runtime.sendMessage({ type: 'cauldron:reconcile' }) as
    { ok: boolean; result?: ReconcileResult } | undefined;
  if (!response?.ok || !response.result) throw new Error('Environment unavailable.');
  return response.result;
}

class OffscreenEngine extends EngineLink {
  readonly #events: EngineEvents;

  constructor(events: EngineEvents) {
    super(FOLDER, events);
    this.#events = events;
    void this.#open();
  }

  async #open(): Promise<void> {
    try {
      await reconcile();
    } catch (error) {
      console.error('Environment startup failed', error);
      this.#events.onProblem('Environment unavailable.');
    }
  }

  override startAgain(): void {
    void this.#open();
  }
}
