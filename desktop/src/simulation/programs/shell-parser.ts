// Reads the language of `sh`: what health checks, entrypoints and people use.

export type Part =
  | { type: 'text'; text: string; quoted: boolean }
  | { type: 'variable'; name: string; operator: string; argument: Word; quoted: boolean }
  | { type: 'command'; body: Command; quoted: boolean }
  | { type: 'arithmetic'; expression: Word; quoted: boolean };

export type Word = Part[];

export interface Redirect {
  /** The file descriptor: 0, 1 or 2. */
  from: number;
  kind: '<' | '>' | '>>' | '&' | 'text';
  target: Word;
}

export type Command = { redirects: Redirect[] } & (
  | { type: 'simple'; assignments: { name: string; value: Word }[]; words: Word[] }
  | { type: 'pipeline'; commands: Command[]; not: boolean }
  | { type: 'and' | 'or'; left: Command; right: Command }
  | { type: 'list'; commands: { command: Command; background: boolean }[] }
  | { type: 'if'; branches: { condition: Command; body: Command }[]; otherwise: Command | null }
  | { type: 'loop'; until: boolean; condition: Command; body: Command }
  | { type: 'for'; name: string; words: Word[] | null; body: Command }
  | { type: 'case'; word: Word; cases: { patterns: Word[]; body: Command }[] }
  | { type: 'subshell' | 'group'; body: Command }
  | { type: 'function'; name: string; body: Command }
);

export class ShellSyntaxError extends Error {
  /** More lines could complete it. */
  readonly isIncomplete: boolean;

  constructor(message: string, isIncomplete = false) {
    super(message);
    this.isIncomplete = isIncomplete;
  }
}

const RESERVED = ['if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', 'case', 'esac', '{', '}', '!'];
const text = (value: string, quoted: boolean): Part => ({ type: 'text', text: value, quoted });

export function parseShell(source: string): Command {
  const parser = new Parser(source);
  const command = parser.list([]);
  if (!parser.isAtEnd) parser.fail();
  return command;
}

class Parser {
  readonly #source: string;
  #at = 0;
  /** Texts that start on the next line, after `<<`. */
  #waiting: { redirect: Redirect; end: string; quoted: boolean; tabs: boolean }[] = [];

  constructor(source: string) {
    this.#source = source;
  }

  get isAtEnd(): boolean {
    this.#skip();
    return this.#at >= this.#source.length;
  }

  fail(): never {
    if (this.#at >= this.#source.length) throw new ShellSyntaxError('syntax error: unexpected end of file', true);
    const found = /^(\n|[;&|<>()]{1,2}|[^\s;&|<>()]+)/.exec(this.#source.slice(this.#at))?.[0] ?? '';
    throw new ShellSyntaxError(`syntax error: unexpected "${found === '\n' ? 'newline' : found}"`);
  }

  /** Commands up to one of these words, a closing bracket or the end. */
  list(ends: string[]): Command {
    const commands: { command: Command; background: boolean }[] = [];
    for (;;) {
      this.#skip(true);
      if (this.#at >= this.#source.length || this.#peek(')') || this.#peek(';;') || ends.includes(this.#reserved() ?? '')) break;
      const command = this.#andOr();
      this.#skip();
      const background = this.#peek('&') && !this.#peek('&&');
      if (background || (this.#peek(';') && !this.#peek(';;'))) this.#at++;
      else if (this.#at < this.#source.length && !this.#peek('\n') && !this.#peek(')') && !this.#peek(';;')) this.fail();
      commands.push({ command, background });
    }
    return { type: 'list', commands, redirects: [] };
  }

  #andOr(): Command {
    let left = this.#pipeline();
    for (;;) {
      this.#skip();
      const type = this.#take('&&') ? 'and' : this.#take('||') ? 'or' : null;
      if (!type) return left;
      this.#skip(true);
      left = { type, left, right: this.#pipeline(), redirects: [] };
    }
  }

  #pipeline(): Command {
    this.#skip();
    const not = this.#reserved() === '!';
    if (not) this.#at++;
    const commands = [this.#command()];
    for (this.#skip(); this.#peek('|') && !this.#peek('||'); this.#skip()) {
      this.#at++;
      this.#skip(true);
      commands.push(this.#command());
    }
    return commands.length === 1 && !not ? commands[0]! : { type: 'pipeline', commands, not, redirects: [] };
  }

  #command(): Command {
    this.#skip();
    const command = this.#compound() ?? this.#simple();
    for (let redirect = this.#redirect(); redirect; redirect = this.#redirect()) command.redirects.push(redirect);
    return command;
  }

  #compound(): Command | null {
    const redirects: Redirect[] = [];
    if (this.#take('(')) {
      const body = this.list([]);
      this.#expect(')');
      return { type: 'subshell', body, redirects };
    }
    const word = this.#reserved();
    if (!word) return null;
    this.#at += word.length;
    switch (word) {
      case '{': return { type: 'group', body: this.#until('}'), redirects };
      case 'if': {
        const branches = [];
        let otherwise: Command | null = null;
        for (let next = 'if'; next !== 'fi'; ) {
          if (next === 'else') {
            otherwise = this.#until('fi');
            break;
          }
          const condition = this.#until('then');
          const body = this.list(['elif', 'else', 'fi']);
          branches.push({ condition, body });
          next = this.#reserved() ?? this.fail();
          this.#at += next.length;
        }
        return { type: 'if', branches, otherwise, redirects };
      }
      case 'while':
      case 'until': return { type: 'loop', until: word === 'until', condition: this.#until('do'), body: this.#until('done'), redirects };
      case 'for': {
        this.#skip();
        const name = this.#match(/^[A-Za-z_]\w*/) ?? this.fail();
        this.#skip(true);
        let words: Word[] | null = null;
        if (this.#reserved() === 'in') {
          this.#at += 2;
          words = [];
          for (let word = this.#word(); word; word = this.#word()) words.push(word);
        }
        this.#skip();
        this.#take(';');
        this.#skip(true);
        if (this.#reserved() !== 'do') this.fail();
        this.#at += 2;
        return { type: 'for', name, words, body: this.#until('done'), redirects };
      }
      case 'case': {
        const word = this.#word() ?? this.fail();
        this.#skip(true);
        if (this.#reserved() !== 'in') this.fail();
        this.#at += 2;
        const cases: { patterns: Word[]; body: Command }[] = [];
        for (;;) {
          this.#skip(true);
          if (this.#reserved() === 'esac') break;
          this.#take('(');
          const patterns = [this.#word() ?? this.fail()];
          for (this.#skip(); this.#take('|'); this.#skip()) patterns.push(this.#word() ?? this.fail());
          this.#expect(')');
          cases.push({ patterns, body: this.list(['esac']) });
          this.#skip(true);
          if (!this.#take(';;') && this.#reserved() !== 'esac') this.fail();
        }
        this.#at += 4;
        return { type: 'case', word, cases, redirects };
      }
      default: {
        this.#at -= word.length;
        return this.fail();
      }
    }
  }

  #simple(): Command {
    const command = { type: 'simple' as const, assignments: [] as { name: string; value: Word }[], words: [] as Word[], redirects: [] as Redirect[] };
    for (;;) {
      this.#skip();
      const redirect = this.#redirect();
      if (redirect) {
        command.redirects.push(redirect);
        continue;
      }
      if (command.words.length === 0) {
        const name = this.#match(/^[A-Za-z_]\w*(?==)/);
        if (name) {
          this.#at++;
          command.assignments.push({ name, value: this.#isWordEnd() ? [] : (this.#word() ?? []) });
          continue;
        }
        const definition = this.#match(/^[A-Za-z_][\w-]*(?=[ \t]*\([ \t]*\))/);
        if (definition) {
          this.#match(/^[ \t]*\([ \t]*\)/);
          this.#skip(true);
          return { type: 'function', name: definition, body: this.#command(), redirects: [] };
        }
      }
      const word = this.#word();
      if (!word) break;
      command.words.push(word);
    }
    if (command.words.length === 0 && command.assignments.length === 0 && command.redirects.length === 0) this.fail();
    return command;
  }

  #redirect(): Redirect | null {
    this.#skip();
    const found = /^(\d?)(<<-?|<&|>&|>>|<|>\|?|&>)/.exec(this.#source.slice(this.#at, this.#at + 5));
    if (!found) return null;
    this.#at += found[0].length;
    const [, number, symbol = ''] = found;
    const from = number ? Number(number) : symbol.startsWith('<') ? 0 : 1;
    this.#skip();
    if (symbol.startsWith('<<')) {
      const word = this.#word() ?? this.fail();
      const redirect: Redirect = { from, kind: 'text', target: [] };
      const end = word.map((part) => (part.type === 'text' ? part.text : '')).join('');
      this.#waiting.push({ redirect, end, quoted: word.some((part) => part.type === 'text' && part.quoted), tabs: symbol === '<<-' });
      return redirect;
    }
    const target = this.#word() ?? this.fail();
    return { from, kind: symbol.endsWith('&') ? '&' : symbol === '>|' || symbol === '&>' ? '>' : (symbol as '<' | '>' | '>>'), target };
  }

  // --- Words -------------------------------------------------------------------------

  #word(): Word | null {
    this.#skip();
    if (this.#isWordEnd()) return null;
    const parts: Word = [];
    while (!this.#isWordEnd()) {
      const char = this.#source[this.#at]!;
      if (char === "'") {
        const end = this.#source.indexOf("'", this.#at + 1);
        if (end < 0) throw new ShellSyntaxError('syntax error: unterminated quoted string', true);
        parts.push(text(this.#source.slice(this.#at + 1, end), true));
        this.#at = end + 1;
      } else if (char === '"') {
        this.#at++;
        parts.push(text('', true), ...this.#parts('"', true));
        this.#at++;
      } else if (char === '\\') {
        const next = this.#source[this.#at + 1] ?? '';
        if (next !== '\n') parts.push(text(next, true));
        this.#at += 2;
      } else if (char === '$' || char === '`') {
        parts.push(this.#dollar(false));
      } else {
        parts.push(text(this.#match(/^[^\s;&|<>()'"\\$`]+/)!, false));
      }
    }
    return parts;
  }

  /** The inside of quotes, or of `${...}` after the operator. Stops in front of `end`. */
  #parts(end: string, quoted: boolean): Word {
    const parts: Word = [];
    let plain = '';
    const flush = () => {
      if (plain) parts.push(text(plain, quoted));
      plain = '';
    };
    for (;;) {
      const char = this.#source[this.#at];
      if (char === undefined) throw new ShellSyntaxError('syntax error: unterminated quoted string', true);
      if (char === end) break;
      if (char === '$' || char === '`') {
        flush();
        parts.push(this.#dollar(quoted));
      } else if (char === '\\') {
        const next = this.#source[this.#at + 1] ?? '';
        this.#at += 2;
        if (quoted && !'$`"\\\n}'.includes(next)) plain += char + next;
        else if (next !== '\n') plain += next;
      } else if (!quoted && (char === "'" || char === '"')) {
        flush();
        this.#at++;
        if (char === "'") {
          const close = this.#source.indexOf("'", this.#at);
          parts.push(text(this.#source.slice(this.#at, close), true));
          this.#at = close;
        } else {
          parts.push(...this.#parts('"', true));
        }
        this.#at++;
      } else {
        plain += char;
        this.#at++;
      }
    }
    flush();
    return parts;
  }

  #dollar(quoted: boolean): Part {
    if (this.#take('`')) {
      const end = /(?<!\\)`/.exec(this.#source.slice(this.#at));
      if (!end) throw new ShellSyntaxError('syntax error: EOF in backquote substitution', true);
      const inner = this.#source.slice(this.#at, this.#at + end.index).replaceAll('\\`', '`');
      this.#at += end.index + 1;
      return { type: 'command', body: parseShell(inner), quoted };
    }
    this.#at++;
    if (this.#take('((')) {
      const expression: Word = [];
      for (let depth = 0; !(depth === 0 && this.#peek('))')); ) {
        const char = this.#source[this.#at];
        if (char === undefined) this.fail();
        if (char === '$') {
          expression.push(this.#dollar(true));
          continue;
        }
        if (char === '(') depth++;
        if (char === ')') depth--;
        expression.push(text(char, true));
        this.#at++;
      }
      this.#at += 2;
      return { type: 'arithmetic', expression, quoted };
    }
    if (this.#take('(')) {
      const body = this.list([]);
      this.#expect(')');
      return { type: 'command', body, quoted };
    }
    if (this.#take('{')) {
      const length = /^#[A-Za-z_@*\d]/.test(this.#source.slice(this.#at, this.#at + 2)) && this.#take('#');
      const name = this.#match(/^(?:[A-Za-z_]\w*|\d+|[@*#?$!-])/) ?? this.fail();
      if (length) {
        this.#expect('}');
        return { type: 'variable', name, operator: 'length', argument: [], quoted };
      }
      const operator = this.#match(/^(?::?[-=+?]|%%?|##?|\/\/?|:)/) ?? '';
      const argument = this.#parts('}', quoted);
      this.#at++;
      return { type: 'variable', name, operator, argument, quoted };
    }
    const name = this.#match(/^(?:[A-Za-z_]\w*|[\d@*#?$!-])/);
    return name ? { type: 'variable', name, operator: '', argument: [], quoted } : text('$', quoted);
  }

  // --- Characters --------------------------------------------------------------------

  /** Skips spaces and comments, and also the ends of lines if it may. */
  #skip(lines = false): void {
    for (;;) {
      this.#match(/^(?:[ \t\r]|\\\n)+/);
      if (this.#peek('#')) this.#match(/^#[^\n]*/);
      if (!this.#peek('\n') || (!lines && this.#waiting.length === 0)) return;
      if (this.#waiting.length > 0) this.#readTexts();
      else this.#at++;
      if (!lines) return;
    }
  }

  /** Reads the texts after the line that has `<<` in it. The end of that line stays. */
  #readTexts(): void {
    const line = this.#at;
    let at = line + 1;
    for (const { redirect, end, quoted, tabs } of this.#waiting.splice(0)) {
      let body = '';
      for (;;) {
        if (at > this.#source.length) throw new ShellSyntaxError('syntax error: unexpected end of file', true);
        const stop = this.#source.indexOf('\n', at);
        const full = this.#source.slice(at, stop < 0 ? undefined : stop);
        const next = tabs ? full.replace(/^\t+/, '') : full;
        at = stop < 0 ? this.#source.length + 1 : stop + 1;
        if (next === end) break;
        body += `${next}\n`;
      }
      redirect.target = quoted ? [text(body, true)] : new Parser(`${body}\0`).#parts('\0', true);
    }
    this.#at = Math.min(at - 1, this.#source.length);
  }

  #isWordEnd(): boolean {
    const char = this.#source[this.#at];
    return char === undefined || /[\s;&|<>()]/.test(char);
  }

  /** The reserved word that comes next, without taking it. */
  #reserved(): string | null {
    const word = /^[^\s;&|<>()'"\\$`]+/.exec(this.#source.slice(this.#at, this.#at + 12))?.[0] ?? '';
    return RESERVED.includes(word) ? word : null;
  }

  #until(end: string): Command {
    const body = this.list([end]);
    if (this.#reserved() !== end) this.fail();
    this.#at += end.length;
    return body;
  }

  #peek(symbol: string): boolean {
    return this.#source.startsWith(symbol, this.#at);
  }

  #take(symbol: string): boolean {
    if (!this.#peek(symbol)) return false;
    this.#at += symbol.length;
    return true;
  }

  #expect(symbol: string): void {
    this.#skip(true);
    if (!this.#take(symbol)) this.fail();
  }

  #match(pattern: RegExp): string | null {
    const found = pattern.exec(this.#source.slice(this.#at));
    if (!found) return null;
    this.#at += found[0].length;
    return found[0];
  }
}
