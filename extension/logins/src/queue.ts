// Which question somebody can see, and which ones come after it. People see one at a time, whatever project it is from.

import type { CauldronClient, LoginQuestion } from '@cauldron/api-client';
import type { Dialog } from './dialog.ts';
import { named } from './marks.ts';

export interface QueueOptions {
  logins: Pick<CauldronClient['logins'], 'seen'>;
  isVisible(): boolean;
}

/** The engine takes a longer pause for a window that is gone. In milliseconds. */
const SAY_SEEN = 10_000;
/** A project can have any name, and any number of projects can ask. */
const LONGEST_NAME = 40;
const MOST_NAMES = 3;

export class Queue {
  readonly #options: QueueOptions;
  #questions: readonly LoginQuestion[] = [];
  /** Usually it is one. What a project needs is beside it. */
  readonly #shown = new Map<string, Dialog>();

  constructor(options: QueueOptions) {
    this.#options = options;
  }

  /** The first question of each project. */
  follow(questions: readonly LoginQuestion[]): void {
    this.#questions = questions;
    this.#tell();
  }

  /** This question is in the dialog for as long as `work` takes, or until `signal` is aborted. */
  async show<T>(id: string, dialog: Dialog, work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    this.#shown.set(id, dialog);
    this.#tell();
    // Its ten minutes only run while somebody can see it. An engine that has gone has no use for this.
    const say = () => void (this.#options.isVisible() && this.#options.logins.seen(id).catch(() => {}));
    say();
    const timer = setInterval(say, SAY_SEEN);
    const hide = () => {
      clearInterval(timer);
      if (this.#shown.get(id) === dialog) this.#shown.delete(id);
      this.#tell();
    };
    signal.addEventListener('abort', hide, { once: true });
    try {
      return await work();
    } finally {
      signal.removeEventListener('abort', hide);
      hide();
    }
  }

  #tell(): void {
    const text = wordsForNext(this.#waiting());
    for (const dialog of this.#shown.values()) dialog.sayNext?.(text);
  }

  /** How many questions of which project nobody sees yet. */
  #waiting(): Map<string, number> {
    const waiting = new Map<string, number>();
    for (const { id, asker, behind } of this.#questions) {
      const count = behind + (this.#shown.has(id) ? 0 : 1);
      const name = asker.project?.name ?? asker.container;
      if (count) waiting.set(name, (waiting.get(name) ?? 0) + count);
    }
    return waiting;
  }
}

/** "3 more questions wait: 2 from blog, 1 from shop." */
export function wordsForNext(waiting: ReadonlyMap<string, number>): string {
  const all = [...waiting.values()].reduce((sum, count) => sum + count, 0);
  if (!all) return '';
  const short = (name: string) => named(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name);
  const names = [...waiting].slice(0, MOST_NAMES);
  const others = waiting.size - names.length;
  const from = names.map(([name, count]) => (waiting.size > 1 ? `${count} from ${short(name)}` : short(name)));
  if (others) from.push(others === 1 ? 'and 1 other environment' : `and ${others} other environments`);
  return `${all === 1 ? '1 more question waits' : `${all} more questions wait`}${waiting.size > 1 ? ': ' : ', from '}${from.join(', ')}.`;
}
