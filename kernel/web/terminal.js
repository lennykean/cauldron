// A very small terminal: it shows text and turns key presses into bytes. The
// editor will use a real one.

export class Terminal {
  #element;
  #lines = [''];
  #column = 0;
  #decoder = new TextDecoder();

  /**
   * @param {HTMLElement} element where to show the text; it receives the keys
   * @param {(text: string) => void} onType what the user types
   */
  constructor(element, onType) {
    this.#element = element;
    element.tabIndex = 0;
    element.addEventListener('keydown', (event) => {
      const text = Terminal.textFor(event);
      if (text === undefined) return;
      event.preventDefault();
      onType(text);
    });
    element.addEventListener('paste', (event) => {
      event.preventDefault();
      onType(event.clipboardData.getData('text').replaceAll(/\r?\n/g, '\r'));
    });
  }

  static textFor({ key, ctrlKey, altKey, metaKey }) {
    if (altKey || metaKey) return undefined;
    if (ctrlKey) {
      const code = key.toUpperCase().charCodeAt(0);
      return key.length === 1 && code >= 64 && code < 96 ? String.fromCharCode(code - 64) : undefined;
    }
    if (key === 'Enter') return '\r';
    if (key === 'Backspace') return '\x7f';
    if (key === 'Tab') return '\t';
    return [...key].length === 1 ? key : undefined;
  }

  /** Shows what a program wrote. */
  write(bytes) {
    for (const character of this.#decoder.decode(bytes, { stream: true })) {
      const last = this.#lines.length - 1;
      if (character === '\n') this.#lines.push('');
      else if (character === '\r') this.#column = 0;
      else if (character === '\b') this.#column = Math.max(0, this.#column - 1);
      else {
        const line = this.#lines[last].padEnd(this.#column);
        this.#lines[last] = line.slice(0, this.#column) + character + line.slice(this.#column + 1);
        this.#column++;
      }
    }
    this.#lines.splice(0, this.#lines.length - 1000);
    this.#element.textContent = this.text;
    this.#element.scrollTop = this.#element.scrollHeight;
  }

  /** Everything on the screen. */
  get text() {
    return this.#lines.map((line) => line.trimEnd()).join('\n');
  }
}
