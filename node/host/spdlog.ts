// VS Code writes its logs with a module for a processor. This does the same with files, for the few parts that VS Code
// uses. See https://www.npmjs.com/package/@vscode/spdlog.

import fs from 'node:fs';
import path from 'node:path';

const NAMES = ['trace', 'debug', 'info', 'warning', 'error', 'critical'] as const;

export class Logger {
  #level = 0;
  #isPlain = false;
  #size = 0;
  readonly #file: string;
  readonly #most: number;
  readonly #count: number;

  constructor(file: string, most: number, count: number) {
    this.#file = file;
    this.#most = most;
    this.#count = count;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.#size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  }

  #log(level: number, message: string): void {
    if (level < this.#level) return;
    const time = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().replace('T', ' ').slice(0, -1);
    const line = this.#isPlain ? message : `${time} [${NAMES[level]}] ${message}\n`;
    if (this.#size && this.#size + line.length > this.#most) this.#rotate();
    this.#size += line.length;
    fs.appendFileSync(this.#file, line);
  }

  /** `name.log` becomes `name.1.log`, and so on. */
  #rotate(): void {
    const { dir, name, ext } = path.parse(this.#file);
    const old = (index: number) => (index ? path.join(dir, `${name}.${index}${ext}`) : this.#file);
    for (let index = this.#count - 2; index >= 0; index--) if (fs.existsSync(old(index))) fs.renameSync(old(index), old(index + 1));
    if (this.#count < 2) fs.rmSync(this.#file, { force: true });
    this.#size = 0;
  }

  trace(message: string): void { this.#log(0, message); }
  debug(message: string): void { this.#log(1, message); }
  info(message: string): void { this.#log(2, message); }
  warn(message: string): void { this.#log(3, message); }
  error(message: string): void { this.#log(4, message); }
  critical(message: string): void { this.#log(5, message); }
  getLevel(): number { return this.#level; }
  setLevel(level: number): void { this.#level = level; }
  /** VS Code only ever sets the pattern that is above. */
  setPattern(): void { this.#isPlain = false; }
  clearFormatters(): void { this.#isPlain = true; }
  flush(): void {}
  drop(): void {}
}

export const setFlushOn = (): void => {};
export const createAsyncRotatingLogger = async (_name: string, file: string, most: number, count: number): Promise<Logger> => new Logger(file, most, count);
export const createRotatingLogger = createAsyncRotatingLogger;
