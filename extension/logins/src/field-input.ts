// One line of a dialog: something to type, to choose, or files of the PC.

import type { DialogField } from './dialog.ts';
import { make } from './make.ts';

/** Each needs an id of its own. */
let abouts = 0;

export class FieldInput {
  readonly element: HTMLElement;
  /** What has the keyboard first. */
  readonly input: HTMLElement;
  files: File[] = [];
  readonly #typed: HTMLInputElement;
  readonly #choice: HTMLSelectElement | undefined;
  readonly #typedChoice: string | undefined;
  readonly #abouts: ReadonlyMap<string, string>;
  readonly #about = make('p', '');
  readonly #chosen = make('span', 'chosen');

  /** `before` is the same line in the content before this one. What is in there stays. */
  constructor({ label, quote, isSecret, value = '', choices, typed, takesFiles }: DialogField, before?: FieldInput) {
    const line = make(takesFiles ? 'div' : 'label', '');
    line.append(make('span', 'label', label));
    if (quote) line.append(Object.assign(document.createElement('blockquote'), { textContent: quote }));
    this.element = make('div', 'field');
    this.element.append(line);
    this.#typedChoice = typed;
    this.#typed = Object.assign(make('input', ''), { type: isSecret ? 'password' : 'text', autocomplete: 'off', spellcheck: false });
    this.#typed.value = before ? before.#typed.value : choices ? '' : value;
    if (choices) {
      const select = (this.#choice = make('select', ''));
      select.append(...choices.map(({ value, label }) => new Option(label, value)));
      // An offer can arrive while somebody types their own value, or disappear before they answer.
      const prior = before ? before.#choice?.value : undefined;
      const kept = prior !== undefined && choices.some((choice) => choice.value === prior) ? prior : undefined;
      const own = before && !before.#choice && before.#typed.value && typed;
      select.value = kept ?? (own || value || choices[0]!.value);
      select.addEventListener('change', () => this.#showTyped());
      line.append(select);
    }
    this.#abouts = new Map(choices?.flatMap(({ value, about }) => (about ? [[value, about] as const] : [])));
    if (this.#abouts.size) {
      // Beside the label, because a screen reader would take it for a part of the name.
      this.#about.id = `cauldron-dialog-about-${++abouts}`;
      this.#about.role = 'status';
      this.#choice!.setAttribute('aria-describedby', this.#about.id);
      // The longest one keeps the room, so nothing moves with another choice.
      const room = make('div', 'abouts');
      room.append(this.#about, ...[...this.#abouts.values()].map((about) => Object.assign(make('p', 'room', about), { ariaHidden: 'true' })));
      this.element.append(room);
    }
    if (takesFiles) {
      const [file, folder] = [this.#picker('Choose File…', false), this.#picker('Choose Folder…', true)];
      line.append(file, folder, this.#chosen);
      this.#take(before?.files ?? []);
      this.input = file;
    } else {
      if (!choices || typed !== undefined) line.append(this.#typed);
      this.input = this.#choice ?? this.#typed;
    }
    this.#showTyped();
  }

  get value(): string {
    if (this.files.length) return this.files[0]!.name;
    return this.#choice && this.#choice.value !== this.#typedChoice ? this.#choice.value : this.#typed.value;
  }

  /** Puts a value in, as if somebody had typed it. */
  type(value: string): void {
    if (this.#choice && this.#typedChoice === undefined) return;
    if (this.#choice) this.#choice.value = this.#typedChoice!;
    this.#typed.value = value;
    this.#showTyped();
    this.element.dispatchEvent(new Event('input', { bubbles: true }));
  }

  #showTyped = (): void => {
    this.#typed.hidden = !!this.#choice && this.#choice.value !== this.#typedChoice;
    this.#about.textContent = this.#abouts.get(this.#choice?.value ?? '') ?? '';
  };

  #picker(label: string, isFolder: boolean): HTMLButtonElement {
    const button = Object.assign(make('button', 'monaco-button monaco-text-button secondary', label), { type: 'button' as const });
    button.addEventListener('click', () => {
      const input = Object.assign(document.createElement('input'), { type: 'file', webkitdirectory: isFolder });
      input.addEventListener('change', () => this.#take([...input.files!]));
      input.click();
    });
    return button;
  }

  #take(files: File[]): void {
    this.files = files;
    const [first] = files;
    if (!first) return;
    const [folder] = first.webkitRelativePath.split('/');
    this.#chosen.textContent = folder ? `${folder} with ${files.length === 1 ? '1 file' : `${files.length} files`}` : first.name;
    this.element.dispatchEvent(new Event('input', { bubbles: true }));
  }
}
