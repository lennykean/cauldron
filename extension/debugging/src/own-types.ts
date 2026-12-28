import type { Disposable } from 'vscode';

/** Types in launch.json for which we answer as long as nobody has installed a debugger that does. */
export class OwnTypes implements Disposable {
  readonly #types: readonly string[];
  readonly #answerFor: (type: string) => Disposable;
  readonly #ours = new Map<string, Disposable>();

  constructor(types: readonly string[], answerFor: (type: string) => Disposable) {
    this.#types = types;
    this.#answerFor = answerFor;
  }

  leaveTo(installed: readonly string[]): void {
    for (const type of this.#types) {
      const isOurs = !installed.includes(type);
      if (isOurs === this.#ours.has(type)) continue;
      if (isOurs) this.#ours.set(type, this.#answerFor(type));
      else {
        this.#ours.get(type)!.dispose();
        this.#ours.delete(type);
      }
    }
  }

  dispose(): void {
    this.leaveTo(this.#types);
  }
}
