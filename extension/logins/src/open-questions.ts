// What waits for an answer right now, for others in the page: the panel for agents says it in the row of a session.

import type { LoginAsker } from '@cauldron/api-client';

export interface OpenQuestion {
  readonly asker: LoginAsker;
  /** Since then, a program waits. In milliseconds since 1970. */
  readonly since: number;
  /** "Stop shop-db?" Undefined while it waits behind another one. */
  readonly title?: string;
}

/** Says `change` when there are others. */
export class OpenQuestions extends EventTarget {
  readonly #open = new Map<string, OpenQuestion>();

  get list(): readonly OpenQuestion[] {
    return [...this.#open.values()];
  }

  set(id: string, question: OpenQuestion): void {
    this.#open.set(id, question);
    this.dispatchEvent(new Event('change'));
  }

  delete(id: string): void {
    if (this.#open.delete(id)) this.dispatchEvent(new Event('change'));
  }
}
