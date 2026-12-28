// The output of programs as a terminal shows it: with colors, and without what they have written over.

export interface Style {
  /** CSS colors. */
  color?: string;
  background?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
}

/** `style` begins at the character `at`, and goes on until the next one. */
export interface Span {
  at: number;
  style: Style;
}

const NAMES = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
/** The theme has these, for its terminal. */
const named = (index: number): string => `var(--vscode-terminal-ansi${index > 7 ? 'Bright' : ''}${NAMES[index % 8]})`;

/** The 256 colors: 16 with names, a cube with 6 steps for each part, and 24 grays. */
function indexed(index: number): string {
  if (index < 16) return named(index);
  if (index > 231) return `rgb(${Array(3).fill(8 + (index - 232) * 10).join(' ')})`;
  const step = (part: number) => (part === 0 ? 0 : 55 + part * 40);
  const cube = index - 16;
  return `rgb(${step(Math.floor(cube / 36))} ${step(Math.floor(cube / 6) % 6)} ${step(cube % 6)})`;
}

const PLAIN: Style = {};

/**
 * Every escape sequence and control character. The first group has the numbers of the common kind,
 * such as `31` in `ESC [31m`, and the second one the letter that says what it does.
 */
// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b(?:\[([\d;:?<=>]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[ -/]*[0-~])|[\x00-\x1f\x7f]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\x00-\x1f\x7f]/;

/** Longer lines are cut off. A browser needs seconds for a line with a megabyte. */
const LONGEST = 20_000;
const TAB = 8;

/** Reads the lines of one stream. A color goes on in the next line, as in a terminal. */
export class AnsiReader {
  #style = PLAIN;

  read(text: string): { text: string; spans: Span[] | undefined } {
    if (!HAS_CONTROL.test(text)) {
      const plain = text.slice(0, LONGEST);
      return { text: plain, spans: this.#style === PLAIN || !plain ? undefined : [{ at: 0, style: this.#style }] };
    }
    const line = new TerminalLine();
    let end = 0;
    for (const match of text.matchAll(ESCAPE)) {
      line.write(text.slice(end, match.index), this.#style);
      end = match.index + match[0].length;
      const [all, numbers = '', letter] = match;
      if (letter === 'm') this.#style = change(this.#style, numbers);
      else line.control(letter ?? all, numbers);
    }
    line.write(text.slice(end), this.#style);
    return line.result();
  }

  /** The same without going on: the next call sees the style from before. */
  peek(text: string): { text: string; spans: Span[] | undefined } {
    const before = this.#style;
    const result = this.read(text);
    this.#style = before;
    return result;
  }
}

/**
 * One line of a terminal. Shells and progress bars go back in it, and write over what was there. What
 * would change other lines is left out, because a log only goes down.
 */
class TerminalLine {
  readonly #letters: string[] = [];
  readonly #styles: Style[] = [];
  #at = 0;

  write(text: string, style: Style): void {
    for (const letter of text) {
      if (this.#at >= LONGEST) return;
      this.#put(letter, style);
    }
  }

  control(what: string, numbers: string): void {
    const count = Math.min(LONGEST, parseInt(numbers, 10) || 1);
    const letters = this.#letters;
    if (what === '\r' || what === 'H') this.#at = 0;
    else if (what === '\b' || what === 'D') this.#at = Math.max(0, this.#at - count);
    else if (what === 'C') this.#at = Math.min(LONGEST, this.#at + count);
    else if (what === 'G') this.#at = count - 1;
    else if (what === '\t') this.write(' '.repeat(TAB - (this.#at % TAB)), PLAIN);
    else if (what === 'P') this.#splice(this.#at, count);
    else if (what === '@') this.#splice(this.#at, 0, Math.min(count, letters.length - this.#at));
    else if (what === 'X') for (let i = this.#at; i < Math.min(letters.length, this.#at + count); i++) [letters[i], this.#styles[i]] = [' ', PLAIN];
    else if (what === 'K' || what === 'J') this.#erase(numbers);
  }

  /** To the end, from the beginning, or everything. */
  #erase(what: string): void {
    if (what === '' || what === '0') this.#splice(this.#at, Infinity);
    else if (what === '1') for (let i = 0; i <= Math.min(this.#at, this.#letters.length - 1); i++) [this.#letters[i], this.#styles[i]] = [' ', PLAIN];
    else this.#splice(0, Infinity);
  }

  #put(letter: string, style: Style): void {
    while (this.#letters.length < this.#at) {
      this.#letters.push(' ');
      this.#styles.push(PLAIN);
    }
    this.#letters[this.#at] = letter;
    this.#styles[this.#at] = style;
    this.#at++;
  }

  #splice(from: number, gone: number, blanks = 0): void {
    this.#letters.splice(from, gone, ...Array<string>(Math.max(0, blanks)).fill(' '));
    this.#styles.splice(from, gone, ...Array<Style>(Math.max(0, blanks)).fill(PLAIN));
  }

  result(): { text: string; spans: Span[] | undefined } {
    const spans: Span[] = [];
    let [at, last] = [0, PLAIN];
    for (const [i, letter] of this.#letters.entries()) {
      const style = this.#styles[i]!;
      if (style !== last) spans.push({ at, style });
      last = style;
      at += letter.length;
    }
    return { text: this.#letters.join(''), spans: spans.length ? spans : undefined };
  }
}

function change(style: Style, numbers: string): Style {
  const next = { ...style };
  // `38:2::255:0:0` is another way to write `38;2;255;0;0`.
  const codes = numbers.replace(/::/g, ':').split(/[;:]/).map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (code === 38 || code === 48) {
      const key = code === 38 ? 'color' : 'background';
      if (codes[i + 1] === 5) next[key] = indexed(Math.min(255, codes[i + 2] ?? 0));
      else if (codes[i + 1] === 2) next[key] = `rgb(${codes.slice(i + 2, i + 5).map((part) => Math.min(255, part || 0)).join(' ')})`;
      i += codes[i + 1] === 5 ? 2 : 4;
    } else apply(next, code);
  }
  for (const key of Object.keys(next) as (keyof Style)[]) if (!next[key]) delete next[key];
  return Object.keys(next).length ? next : PLAIN;
}

function apply(style: Style, code: number): void {
  if (code === 0) for (const key of Object.keys(style) as (keyof Style)[]) delete style[key];
  else if (code === 1) style.bold = true;
  else if (code === 2) style.dim = true;
  else if (code === 3) style.italic = true;
  else if (code === 4 || code === 21) style.underline = true;
  else if (code === 7) style.inverse = true;
  else if (code === 9) style.strike = true;
  else if (code === 22) style.bold = style.dim = false;
  else if (code === 23) style.italic = false;
  else if (code === 24) style.underline = false;
  else if (code === 27) style.inverse = false;
  else if (code === 29) style.strike = false;
  else if (code >= 30 && code <= 37) style.color = named(code - 30);
  else if (code === 39) style.color = undefined;
  else if (code >= 40 && code <= 47) style.background = named(code - 40);
  else if (code === 49) style.background = undefined;
  else if (code >= 90 && code <= 97) style.color = named(code - 82);
  else if (code >= 100 && code <= 107) style.background = named(code - 92);
}
