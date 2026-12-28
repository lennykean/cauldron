// A terminal without a window. It is the same code as in the editor: xterm.js.
import headless, { type IBufferCell, type Terminal } from '@xterm/headless';

export interface Size {
  width: number;
  height: number;
}

/** What xterm.js calls the ways to name a color. */
const PALETTE = [1 << 24, 2 << 24];
const RGB = 3 << 24;

function color(mode: number, value: number): string {
  if (PALETTE.includes(mode)) return `${value}`;
  return mode === RGB ? `#${value.toString(16).padStart(6, '0')}` : '';
}

/** Everything about a character except the character itself. */
function styleOf(cell: IBufferCell): string {
  const [front, back] = [color(cell.getFgColorMode(), cell.getFgColor()), color(cell.getBgColorMode(), cell.getBgColor())];
  const names = [
    cell.isBold() && 'bold',
    cell.isDim() && 'dim',
    cell.isItalic() && 'italic',
    cell.isUnderline() && 'underline',
    cell.isInverse() && 'inverse',
    front && `color ${front}`,
    back && `on ${back}`,
  ];
  return names.filter(Boolean).join(' ');
}

export class Screen {
  readonly #terminal: Terminal;
  #bells = 0;
  #title = '';

  /** `answer` gets what a terminal says by itself, for example where the cursor is. */
  constructor({ width, height }: Size, answer: (text: string) => void) {
    this.#terminal = new headless.Terminal({ cols: width, rows: height, allowProposedApi: true });
    this.#terminal.onData(answer);
    this.#terminal.onBinary(answer);
    this.#terminal.onBell(() => void this.#bells++);
    this.#terminal.onTitleChange((title) => void (this.#title = title));
  }

  /** Resolves when the output is on the screen. */
  write(output: Uint8Array): Promise<void> {
    return new Promise((resolve) => this.#terminal.write(output, resolve));
  }

  resize({ width, height }: Size): void {
    this.#terminal.resize(width, height);
  }

  /** Arrow keys and some others send something else when a program has asked for that. */
  keysFor(text: string): string {
    return this.#terminal.modes.applicationCursorKeysMode ? text.replace(/\x1b\[(?=[A-DHF])/g, '\x1bO') : text;
  }

  /** Lines without the spaces at their ends. */
  lines(): string[] {
    const { active } = this.#terminal.buffer;
    return Array.from({ length: this.#terminal.rows }, (_, row) =>
      active.getLine(active.viewportY + row)?.translateToString(true) ?? '');
  }

  /**
   * What somebody sees, as text: the lines, and what is not plain about them. `change` replaces
   * what is different each time, and nothing is said about the colors of `plain` lines.
   */
  describe(change: (lines: string[]) => string[], plain?: RegExp): string {
    const { active } = this.#terminal.buffer;
    // Whether a program has written spaces at the end of a line is nothing that anybody sees.
    const changed = change(this.lines());
    const lines = changed.map((line) => `|${line}`.trimEnd());
    while (lines.at(-1) === '|') lines.pop();
    const notes = [`cursor ${active.cursorY + 1}:${active.cursorX + 1}`];
    if (active.type === 'alternate') notes.push('second screen');
    if (this.#title) notes.push(`title ${change([this.#title])}`);
    if (this.#bells) notes.push(`bells ${this.#bells}`);
    return [...lines, `(${notes.join(', ')})`, ...this.#styles((row, line) => plain?.test(line) || plain?.test(changed[row]))].join('\n');
  }

  /** Where the text has colors and the like: line, from, to. */
  #styles(isPlain: (row: number, line: string) => boolean | undefined): string[] {
    const { active } = this.#terminal.buffer;
    const found: string[] = [];
    for (let row = 0; row < this.#terminal.rows; row++) {
      const line = active.getLine(active.viewportY + row);
      if (line && isPlain(row, line.translateToString())) continue;
      const styles = Array.from({ length: this.#terminal.cols }, (_, column) => {
        const cell = line?.getCell(column);
        return cell ? styleOf(cell) : '';
      });
      let start = 0;
      for (let column = 1; column <= styles.length; column++) {
        if (styles[column] === styles[start]) continue;
        if (styles[start]) found.push(` ${row + 1}:${start + 1}-${column} ${styles[start]}`);
        start = column;
      }
    }
    return found;
  }
}
