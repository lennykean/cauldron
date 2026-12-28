// `sh` and `bash`: runs scripts, and offers a plain prompt in a terminal.

import { RuntimeError } from '../../../../machine/src/types.ts';
import { FileError } from '../files.ts';
import { FunctionOutput, Pipe, Terminal, TextInput, type Input, type Output } from '../pipes.ts';
import { SIGNALS, type Main, type Process } from '../process.ts';
import { parseShell, ShellSyntaxError, type Command, type Redirect, type Word } from './shell-parser.ts';

interface Io {
  stdin: Input;
  stdout: Output;
  stderr: Output;
}

class Leave extends Error {
  readonly kind: 'break' | 'continue' | 'return' | 'exit';
  /** How many loops, or the exit code. */
  readonly value: number;

  constructor(kind: Leave['kind'], value: number) {
    super(kind);
    this.kind = kind;
    this.value = value;
  }
}

/** A mistake in the script that ends it, such as a missing file for a redirection. */
class Problem extends Error {
  readonly code: number;

  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

/** A piece of a command line. `pattern` is a regular expression if it has to match files. */
interface Field {
  text: string;
  pattern: string;
  isPattern: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pattern of the shell as a regular expression. Quoted text is only itself. */
function globSource(text: string): string {
  return text.replace(/\[!?[^\]]+\]|[\s\S]/g, (part) => (part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.length > 1 ? part.replace('[!', '[^') : escape(part)));
}

export class Shell {
  readonly process: Process;
  readonly variables: Map<string, string>;
  readonly exported: Set<string>;
  readonly functions: Map<string, Command>;
  positional: string[];
  /** `$0`, which is also in error messages. */
  name: string;
  readonly #options = { errexit: false };
  #status = 0;
  #background = '';
  /** Inside of `if`, `&&` and so on, an error does not end the script. */
  #guards = 0;
  /** What Ctrl-C stops. */
  running: Process[] = [];

  constructor(process: Process, name: string, positional: string[] = [], from?: Shell) {
    this.process = process;
    this.name = name;
    this.positional = positional;
    this.variables = new Map(from ? from.variables : Object.entries({ ...process.env, PWD: process.cwd, IFS: ' \t\n' }));
    this.exported = new Set(from ? from.exported : [...Object.keys(process.env), 'PWD']);
    this.functions = new Map(from?.functions);
    if (from) this.#status = from.#status;
  }

  /** Runs a whole script, and returns the exit code. */
  async runScript(source: string, io: Io = this.process): Promise<number> {
    try {
      const command = parseShell(source);
      return await this.#run(command, io);
    } catch (error) {
      if (error instanceof Leave) return error.kind === 'exit' || error.kind === 'return' ? error.value : this.#status;
      if (error instanceof ShellSyntaxError || error instanceof Problem) {
        await this.#complain(io, error.message);
        return error instanceof Problem ? error.code : 2;
      }
      throw error;
    }
  }

  get status(): number {
    return this.#status;
  }

  #complain(io: Io, message: string): Promise<void> {
    const text = this.#isBash ? `${this.name}: line 1: ${message}\n` : `${this.name}: ${message}\n`;
    return this.process.wait(io.stderr.write(encoder.encode(text)));
  }

  get #isBash(): boolean {
    return this.process.name === 'bash';
  }

  // --- Commands ----------------------------------------------------------------------

  async #run(command: Command, io: Io): Promise<number> {
    const { redirects } = command;
    if (redirects.length > 0 && command.type !== 'simple') return this.#run({ ...command, redirects: [] }, await this.#redirect(redirects, io));
    switch (command.type) {
      case 'simple': return this.#finish(await this.#simple(command, io));
      case 'list': {
        for (const { command: next, background } of command.commands) {
          if (background) this.#startInBackground(next, io);
          else await this.#run(next, io);
        }
        return this.#status;
      }
      case 'and':
      case 'or': {
        const status = await this.#guarded(() => this.#run(command.left, io));
        return (status === 0) === (command.type === 'and') ? this.#run(command.right, io) : status;
      }
      case 'pipeline': {
        if (command.commands.length === 1) return this.#set(Number((await this.#guarded(() => this.#run(command.commands[0]!, io))) === 0));
        const status = await this.#pipeline(command.commands, io);
        return command.not ? this.#set(Number(status === 0)) : this.#finish(status);
      }
      case 'if': {
        for (const { condition, body } of command.branches) {
          if ((await this.#guarded(() => this.#run(condition, io))) === 0) return this.#run(body, io);
        }
        return command.otherwise ? this.#run(command.otherwise, io) : this.#set(0);
      }
      case 'loop': {
        return this.#loop(async () => {
          if (((await this.#guarded(() => this.#run(command.condition, io))) === 0) === command.until) return false;
          await this.#run(command.body, io);
          return true;
        });
      }
      case 'for': {
        const items = command.words ? await this.#expandAll(command.words, io) : [...this.positional];
        return this.#loop(async () => {
          const item = items.shift();
          if (item === undefined) return false;
          this.variables.set(command.name, item);
          await this.#run(command.body, io);
          return true;
        });
      }
      case 'case': {
        const value = await this.#text(command.word, io);
        for (const { patterns, body } of command.cases) {
          for (const pattern of patterns) {
            if (new RegExp(`^${(await this.#pattern(pattern, io)).replaceAll('[^/]', '[^]')}$`).test(value)) return this.#run(body, io);
          }
        }
        return this.#set(0);
      }
      case 'group': return this.#run(command.body, io);
      case 'subshell': return this.#finish(await this.process.wait(this.#fork(command.body, io).exit));
      case 'function': {
        this.functions.set(command.name, command.body);
        return this.#set(0);
      }
    }
  }

  #set(status: number): number {
    this.#status = status;
    return status;
  }

  /** `set -e` ends the script here. */
  #finish(status: number): number {
    this.#status = status;
    if (status !== 0 && this.#options.errexit && this.#guards === 0) throw new Leave('exit', status);
    return status;
  }

  async #guarded(run: () => Promise<number>): Promise<number> {
    this.#guards++;
    try {
      return await run();
    } finally {
      this.#guards--;
    }
  }

  async #loop(step: () => Promise<boolean>): Promise<number> {
    this.#set(0);
    for (;;) {
      try {
        if (!(await step())) return this.#status;
        // A loop without any waiting must not hold up everything else.
        await this.process.sleep(0);
      } catch (error) {
        if (!(error instanceof Leave) || (error.kind !== 'break' && error.kind !== 'continue')) throw error;
        if (error.value > 1) throw new Leave(error.kind, error.value - 1);
        this.#set(0);
        if (error.kind === 'break') return 0;
      }
    }
  }

  async #pipeline(commands: Command[], io: Io): Promise<number> {
    const pipes = commands.slice(1).map(() => new Pipe());
    const processes: Process[] = [];
    // Nothing is over before all have started.
    for (const pipe of pipes) pipe.open();
    for (const [i, command] of commands.entries()) {
      const input = pipes[i - 1];
      const child = await this.#start(command, { ...io, stdin: input ?? io.stdin, stdout: pipes[i] ?? io.stdout });
      void child.exit.then(() => input?.break());
      processes.push(child);
    }
    for (const pipe of pipes) pipe.close();
    return this.#waitFor(processes);
  }

  async #waitFor(processes: Process[]): Promise<number> {
    this.running = processes;
    try {
      const codes = await Promise.all(processes.map((process) => this.process.wait(process.exit)));
      return codes.at(-1)!;
    } finally {
      this.running = [];
    }
  }

  /** A command in a process of its own. A program becomes that process, and everything else gets a copy of the shell. */
  async #start(command: Command, io: Io): Promise<Process> {
    if (command.type === 'simple' && command.words.length > 0 && command.assignments.length === 0) {
      const args = await this.#expandAll(command.words, io);
      if (args[0] !== undefined && !this.functions.has(args[0]) && !(args[0] in BUILTINS)) {
        try {
          return this.process.spawn(args, { ...(await this.#redirect(command.redirects, io)), env: this.#environment(), cwd: this.process.cwd });
        } catch (error) {
          if (!(error instanceof RuntimeError)) throw error;
        }
      }
    }
    return this.#fork(command, io);
  }

  #fork(command: Command, io: Io): Process {
    return this.process.fork(async (child) => {
      const shell = new Shell(child, this.name, [...this.positional], this);
      Object.assign(shell.#options, this.#options);
      try {
        return await shell.#run(command, child);
      } catch (error) {
        if (error instanceof Leave) return error.kind === 'break' || error.kind === 'continue' ? shell.#status : error.value;
        if (!(error instanceof Problem)) throw error;
        await shell.#complain(child, error.message);
        return error.code;
      }
    }, { ...io, cwd: this.process.cwd });
  }

  #startInBackground(command: Command, io: Io): void {
    const child = this.#fork(command, { ...io, stdin: new TextInput() });
    this.#background = String(child.pid);
    this.#status = 0;
  }

  async #simple(command: Command & { type: 'simple' }, io: Io): Promise<number> {
    this.#substitution = 0;
    const args = await this.#expandAll(command.words, io);
    const values = [];
    for (const { name, value } of command.assignments) values.push([name, await this.#text(value, io)] as const);
    const own = await this.#redirect(command.redirects, io);
    const [name] = args;
    if (name === undefined) {
      for (const [name, value] of values) this.variables.set(name, value);
      // `x=$(false)` fails.
      return this.#substitution;
    }
    const body = this.functions.get(name);
    if (body) return this.#call(body, args.slice(1), own);
    const builtin = BUILTINS[name];
    if (builtin) {
      for (const [name, value] of values) this.variables.set(name, value);
      return builtin(this, args, own);
    }
    return this.runProgram(args, own, Object.fromEntries(values));
  }

  async runProgram(args: string[], io: Io, more: Record<string, string> = {}): Promise<number> {
    try {
      const child = this.process.spawn(args, { ...io, env: { ...this.#environment(), ...more }, cwd: this.process.cwd });
      return await this.#waitFor([child]);
    } catch (error) {
      return this.#explain(args[0]!, error, io);
    }
  }

  async #explain(name: string, error: unknown, io: Io): Promise<number> {
    if (!(error instanceof RuntimeError)) throw error;
    const isMissing = error.kind === 'programNotFound';
    const reason = error.message.replace(/^exec: "(?:[^"\\]|\\.)*": /, '');
    const notFound = name.includes('/') ? (this.#isBash ? 'No such file or directory' : 'not found') : this.#isBash ? 'command not found' : 'not found';
    await this.#complain(io, `${name}: ${isMissing ? notFound : reason.replace('permission denied', 'Permission denied')}`);
    return isMissing ? 127 : 126;
  }

  async #call(body: Command, args: string[], io: Io): Promise<number> {
    const before = this.positional;
    this.positional = args;
    try {
      return await this.#run(body, io);
    } catch (error) {
      if (error instanceof Leave && error.kind === 'return') return error.value;
      throw error;
    } finally {
      this.positional = before;
    }
  }

  #environment(): Record<string, string> {
    return Object.fromEntries([...this.exported].flatMap((name) => (this.variables.has(name) ? [[name, this.variables.get(name)!]] : [])));
  }

  async #redirect(redirects: Redirect[], io: Io): Promise<Io> {
    const own = { ...io };
    for (const { from, kind, target } of redirects) {
      const name = await this.#text(target, io);
      if (kind === 'text') {
        own.stdin = new TextInput(name);
        continue;
      }
      if (kind === '&') {
        const output = name === '-' ? new FunctionOutput() : name === '2' ? own.stderr : own.stdout;
        if (from === 2) own.stderr = output;
        else if (from === 1) own.stdout = output;
        continue;
      }
      const path = this.process.path(name);
      try {
        if (kind === '<') {
          own.stdin = new TextInput(name === '/dev/stdin' ? null : this.process.files.read(path));
          continue;
        }
        const output = name === '/dev/stdout' ? io.stdout : name === '/dev/stderr' ? io.stderr : name === '/dev/tty' && this.process.terminal ? this.process.terminal : this.#fileOutput(path, kind === '>>');
        if (from === 2) own.stderr = output;
        else own.stdout = output;
      } catch (error) {
        if (!(error instanceof FileError)) throw error;
        const text = this.#isBash ? error.message : `can't ${kind === '<' ? 'open' : 'create'} ${name}: ${error.message.replace('No such file', kind === '<' ? 'no such file' : 'nonexistent directory').replace(/ or directory$|(?<=directory) or directory$/, '')}`;
        throw new Problem(this.#isBash ? `${name}: ${text}` : text);
      }
    }
    return own;
  }

  #fileOutput(path: string, append: boolean): Output {
    const { files, user } = this.process;
    const owner = { uid: user.uid, gid: user.gid };
    files.write(path, '', { append, ...owner });
    return new FunctionOutput((data) => files.write(path, data, { append: true, ...owner }));
  }

  // --- Words -------------------------------------------------------------------------

  /** The status of the last `$(...)` in a command. */
  #substitution = 0;

  async #expandAll(words: Word[], io: Io): Promise<string[]> {
    const all: string[] = [];
    for (const word of words) {
      for (const { text, pattern, isPattern } of await this.#fields(word, io)) all.push(...((isPattern && this.#matchFiles(pattern)) || [text]));
    }
    return all;
  }

  /** One text, without splitting it. */
  async #text(word: Word, io: Io): Promise<string> {
    return (await this.#fields(word, io, false)).map(({ text }) => text).join(' ');
  }

  async #pattern(word: Word, io: Io): Promise<string> {
    return (await this.#fields(word, io, false)).map(({ pattern }) => pattern).join(' ');
  }

  async #fields(word: Word, io: Io, splits = true): Promise<Field[]> {
    const fields: Field[] = [];
    let current: Field | null = null;
    const add = (text: string, quoted: boolean) => {
      current ??= { text: '', pattern: '', isPattern: false };
      current.text += text;
      current.pattern += quoted ? escape(text) : globSource(text);
      current.isPattern ||= !quoted && /[*?[]/.test(text);
    };
    const flush = () => {
      if (current) fields.push(current);
      current = null;
    };
    for (const [i, part] of word.entries()) {
      if (part.type === 'text') {
        const home = i === 0 && !part.quoted && /^~(?=$|\/)/.test(part.text) ? (this.variables.get('HOME') ?? '/') + part.text.slice(1) : part.text;
        add(home, part.quoted);
        continue;
      }
      // "$@" keeps the arguments apart.
      if (part.type === 'variable' && part.name === '@' && part.operator === '' && splits) {
        for (const [i, value] of this.positional.entries()) {
          if (i > 0) flush();
          add(value, part.quoted);
        }
        continue;
      }
      const value = await this.#value(part, io);
      if (part.quoted || !splits) {
        add(value, part.quoted);
        continue;
      }
      const separators = this.variables.get('IFS') ?? ' \t\n';
      const pieces = separators === '' ? [value] : value.split(new RegExp(`[${escape(separators)}]+`));
      for (const [i, piece] of pieces.entries()) {
        if (i > 0) flush();
        if (piece) add(piece, false);
      }
    }
    flush();
    return fields;
  }

  async #value(part: Exclude<Word[number], { type: 'text' }>, io: Io): Promise<string> {
    if (part.type === 'arithmetic') return String(this.#calculate(await this.#text(part.expression, io)));
    if (part.type === 'command') {
      let text = '';
      const texts = new TextDecoder();
      const output = new FunctionOutput((data) => (text += texts.decode(data, { stream: true })));
      const child = await this.#start(part.body.type === 'list' && part.body.commands.length === 1 ? part.body.commands[0]!.command : part.body, { ...io, stdout: output });
      this.#substitution = await this.process.wait(child.exit);
      this.#status = this.#substitution;
      return text.replaceAll('\0', '').replace(/\n+$/, '');
    }
    const { name, operator, argument } = part;
    const value = this.#lookup(name);
    if (operator === 'length') return String([...(value ?? '')].length);
    const isMissing = value === undefined || (operator.startsWith(':') && value === '');
    switch (operator.replace(':', '')) {
      case '-': return isMissing ? this.#text(argument, io) : value;
      case '+': return isMissing ? '' : this.#text(argument, io);
      case '=': {
        if (!isMissing) return value;
        const text = await this.#text(argument, io);
        this.variables.set(name, text);
        return text;
      }
      case '?': {
        if (!isMissing) return value;
        throw new Problem(`${name}: ${(await this.#text(argument, io)) || 'parameter not set'}`, 2);
      }
      case '': {
        // `${name:2:3}`
        if (operator !== ':') return value ?? '';
        const [from = 0, length] = (await this.#text(argument, io)).split(':').map(Number);
        return (value ?? '').slice(from, length === undefined ? undefined : from + length);
      }
      default: return cut(value ?? '', operator, await this.#pattern(argument, io));
    }
  }

  #lookup(name: string): string | undefined {
    switch (name) {
      case '?': return String(this.#status);
      case '#': return String(this.positional.length);
      case '$': return String(this.process.pid);
      case '!': return this.#background;
      case '-': return '';
      case '@':
      case '*': return this.positional.join(' ');
      case '0': return this.name;
      case 'RANDOM': return String(this.process.container.kernel.random.integer(0, 32767));
      default: return /^\d+$/.test(name) ? this.positional[Number(name) - 1] : this.variables.get(name);
    }
  }

  /** Files that match, or null if there are none. */
  #matchFiles(pattern: string): string[] | null {
    const isAbsolute = pattern.startsWith('/');
    let found = [''];
    // A slash only stands between folders, because `*` and `?` leave it out.
    for (const part of pattern.split(/\/(?![^[]*\])/).filter((part, i) => part !== '' || i > 0)) {
      const matcher = new RegExp(`^${part}$`);
      const next: string[] = [];
      for (const folder of found) {
        const base = `${isAbsolute ? '/' : ''}${folder}`;
        const node = this.process.files.look(this.process.path(base || '.'));
        if (node?.type !== 'directory') continue;
        const names = this.process.files.list(this.process.path(base || '.')).map(({ name }) => name);
        for (const name of ['.', '..', ...names]) {
          if (matcher.test(name) && (!name.startsWith('.') || part.startsWith('\\.'))) next.push(folder ? `${folder}/${name}` : name);
        }
      }
      found = next;
    }
    return found.length > 0 ? found.map((path) => (isAbsolute ? `/${path}` : path)) : null;
  }

  #calculate(expression: string): number {
    const tokens = expression.match(/\d+|[A-Za-z_]\w*|<<|>>|<=|>=|==|!=|&&|\|\||[-+*\/%()<>!?:&|^~]/g) ?? [];
    let at = 0;
    const levels = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
    const level = (depth: number): number => {
      if (depth === levels.length) return single();
      let left = level(depth + 1);
      while (levels[depth]!.includes(tokens[at] ?? '')) left = apply(tokens[at++]!, left, level(depth + 1));
      return left;
    };
    const single = (): number => {
      const token = tokens[at++];
      if (token === undefined) return 0;
      if (token === '-') return -single();
      if (token === '+') return single();
      if (token === '!') return Number(single() === 0);
      if (token === '~') return ~single();
      if (token === '(') {
        const value = choice();
        at++;
        return value;
      }
      return /^\d/.test(token) ? Number(token) : Number(this.#lookup(token) ?? 0) || 0;
    };
    const apply = (operator: string, a: number, b: number): number => {
      switch (operator) {
        case '||': return Number(a !== 0 || b !== 0);
        case '&&': return Number(a !== 0 && b !== 0);
        case '|': return a | b;
        case '^': return a ^ b;
        case '&': return a & b;
        case '==': return Number(a === b);
        case '!=': return Number(a !== b);
        case '<': return Number(a < b);
        case '>': return Number(a > b);
        case '<=': return Number(a <= b);
        case '>=': return Number(a >= b);
        case '<<': return a << b;
        case '>>': return a >> b;
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        default: {
          if (b === 0) throw new Problem('arithmetic syntax error: divide by zero', 2);
          return operator === '/' ? Math.trunc(a / b) : a % b;
        }
      }
    };
    const choice = (): number => {
      const condition = level(0);
      if (tokens[at] !== '?') return condition;
      at++;
      const yes = choice();
      at++;
      const no = choice();
      return condition !== 0 ? yes : no;
    };
    return choice();
  }

  // --- For the builtins -----------------------------------------------------------------

  leave(kind: Leave['kind'], value: string | undefined): never {
    const isLoop = kind === 'break' || kind === 'continue';
    throw new Leave(kind, value === undefined ? (isLoop ? 1 : this.#status) : Number(value) & 255);
  }

  setOption(name: string, value: boolean): void {
    if (name === 'e' || name === 'errexit') this.#options.errexit = value;
  }

  /** Becomes another program. */
  async exec(args: string[], io: Io): Promise<number> {
    const { process } = this;
    process.env = this.#environment();
    // Other processes may still have the old ones open.
    for (const [name, output] of [['stdout', io.stdout], ['stderr', io.stderr]] as const) {
      if (process[name] === output) continue;
      output.open();
      process[name].close();
      process[name] = output;
    }
    process.stdin = io.stdin;
    if (args.length === 0) return 0;
    try {
      throw new Leave('exit', await process.exec(args));
    } catch (error) {
      if (error instanceof RuntimeError) throw new Leave('exit', await this.#explain(args[0]!, error, io));
      throw error;
    }
  }
}

/** `${name%pattern}` and the others. */
function cut(value: string, operator: string, pattern: string): string {
  const any = pattern.replaceAll('[^/]', '[^]');
  const lazy = any.replaceAll('[^]*', '[^]*?');
  switch (operator) {
    case '#': return value.replace(new RegExp(`^${lazy}`), '');
    case '##': return value.replace(new RegExp(`^${any}`), '');
    case '%': {
      for (let at = value.length; at >= 0; at--) if (new RegExp(`^${any}$`).test(value.slice(at))) return value.slice(0, at);
      return value;
    }
    case '%%': return value.replace(new RegExp(`${any}$`), '');
    default: {
      const [from = '', to = ''] = any.split(/(?<!\\)\/(.*)/s);
      return value.replace(new RegExp(from, operator === '//' ? 'g' : ''), to.replaceAll('\\', ''));
    }
  }
}

// --- Builtins --------------------------------------------------------------------------

const unread = new WeakMap<Input, string>();

type Builtin = (shell: Shell, args: string[], io: Io) => Promise<number>;

const say = async (io: Io, text: string): Promise<number> => {
  await io.stdout.write(encoder.encode(text));
  return 0;
};

export const BUILTINS: Record<string, Builtin> = {
  ':': async () => 0,
  true: async () => 0,
  false: async () => 1,
  echo: (_, args, io) => say(io, echo(args.slice(1))),
  printf: (_, args, io) => say(io, printf(args[1] ?? '', args.slice(2))),
  test: async ({ process }, args) => Number(!test(process, args.slice(1))),
  '[': async ({ process }, args) => Number(!test(process, args.slice(1, -1))),
  '[[': async ({ process }, args) => Number(!test(process, args.slice(1, -1))),
  pwd: ({ process }, _, io) => say(io, `${process.cwd}\n`),
  async cd({ process, variables, name }, args, io) {
    const wanted = args.filter((arg) => arg !== '--')[1] ?? variables.get('HOME') ?? '/';
    const target = wanted === '-' ? (variables.get('OLDPWD') ?? '/') : wanted;
    const path = process.path(target);
    const node = process.files.look(path);
    if (node?.type !== 'directory') {
      const reason = node ? 'Not a directory' : 'No such file or directory';
      await io.stderr.write(encoder.encode(process.name === 'bash' ? `bash: line 1: cd: ${target}: ${reason}\n` : `${name}: cd: can't cd to ${target}: ${reason}\n`));
      return 1;
    }
    variables.set('OLDPWD', process.cwd);
    process.cwd = process.files.real(path);
    variables.set('PWD', process.cwd);
    return wanted === '-' ? say(io, `${process.cwd}\n`) : 0;
  },
  async export({ variables, exported }, args, io) {
    if (args.length === 1 || args[1] === '-p') return say(io, [...exported].sort().map((name) => `export ${name}='${variables.get(name) ?? ''}'\n`).join(''));
    for (const arg of args.slice(1)) {
      const [name = '', value] = arg.split(/=(.*)/s);
      if (value !== undefined) variables.set(name, value);
      exported.add(name);
    }
    return 0;
  },
  local: async ({ variables }, args) => {
    for (const arg of args.slice(1)) variables.set(arg.split('=')[0]!, arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : '');
    return 0;
  },
  readonly: async (shell, args, io) => BUILTINS.local!(shell, args, io),
  async unset({ variables, exported, functions }, args) {
    for (const name of args.slice(1)) {
      variables.delete(name);
      exported.delete(name);
      functions.delete(name);
    }
    return 0;
  },
  async set(shell, args, io) {
    if (args.length === 1) return say(io, [...shell.variables].sort().map(([name, value]) => `${name}='${value}'\n`).join(''));
    const rest = args.slice(1);
    while (/^[-+][a-z]+$/.test(rest[0] ?? '')) {
      const option = rest.shift()!;
      if (option.slice(1) === 'o') shell.setOption(rest.shift() ?? '', option[0] === '-');
      else for (const letter of option.slice(1)) shell.setOption(letter, option[0] === '-');
    }
    if (rest[0] === '--') shell.positional = rest.slice(1);
    else if (rest.length > 0) shell.positional = rest;
    return 0;
  },
  async shift(shell, args) {
    shell.positional = shell.positional.slice(Number(args[1] ?? 1));
    return 0;
  },
  exit: async (shell, args) => shell.leave('exit', args[1]),
  return: async (shell, args) => shell.leave('return', args[1]),
  break: async (shell, args) => shell.leave('break', args[1]),
  continue: async (shell, args) => shell.leave('continue', args[1]),
  exec: async (shell, args, io) => shell.exec(args.slice(args[1] === '--' ? 2 : 1), io),
  eval: async (shell, args, io) => shell.runScript(args.slice(1).join(' '), io),
  async '.'(shell, args, io) {
    const path = shell.process.path(args[1] ?? '');
    if (shell.process.files.look(path)?.type === 'file') return shell.runScript(shell.process.files.readText(path), io);
    await io.stderr.write(encoder.encode(`${shell.name}: .: can't open '${args[1]}': No such file or directory\n`));
    return 2;
  },
  source: async (shell, args, io) => BUILTINS['.']!(shell, args, io),
  async command(shell, args, io) {
    if (args[1] !== '-v' && args[1] !== '-V') return args[1]! in BUILTINS ? BUILTINS[args[1]!]!(shell, args.slice(1), io) : shell.runProgram(args.slice(1), io);
    const name = args[2] ?? '';
    if (name in BUILTINS || shell.functions.has(name)) return say(io, `${name}\n`);
    const path = findInPath(shell.process, name);
    return path ? say(io, `${path}\n`) : 127;
  },
  async type(shell, args, io) {
    const name = args[1] ?? '';
    const path = findInPath(shell.process, name);
    if (name in BUILTINS) return say(io, `${name} is a shell builtin\n`);
    return path ? say(io, `${name} is ${path}\n`) : (await say(io, `${name}: not found\n`), 127);
  },
  async read({ process, variables }, args, io) {
    const names = args.slice(1).filter((arg) => !arg.startsWith('-'));
    // What comes after the line is for the next `read`.
    let text = unread.get(io.stdin) ?? '';
    while (!text.includes('\n')) {
      const data = await process.wait(io.stdin.read());
      if (!data) break;
      text += decoder.decode(data);
    }
    if (!text) return 1;
    const [line = '', ...rest] = text.split('\n');
    unread.set(io.stdin, rest.join('\n'));
    const words = line.trim().split(/\s+/);
    for (const [i, name] of (names.length > 0 ? names : ['REPLY']).entries()) variables.set(name, i === names.length - 1 || names.length === 0 ? words.slice(i).join(' ') : (words[i] ?? ''));
    return 0;
  },
  async kill({ process }, args, io) {
    const targets = args.slice(1);
    const option = targets[0]?.startsWith('-') ? targets.shift()! : '-TERM';
    if (option === '-l') return say(io, `${Object.keys(SIGNALS).join(' ')}\n`);
    const name = option === '-s' ? (targets.shift() ?? '') : option.slice(1);
    const signal = /^\d+$/.test(name) ? Number(name) : SIGNALS[name.replace(/^SIG/, '')];
    const isBash = process.name === 'bash';
    const complain = async (text: string) => {
      await io.stderr.write(encoder.encode(`${text}\n`));
      return 1;
    };
    if (signal === undefined) return complain(isBash ? `bash: line 1: kill: ${name}: invalid signal specification` : `sh: bad signal name '${name}'`);
    let status = 0;
    for (const target of targets) {
      const found = process.container.processes.get(Number(target));
      if (!found) status = await complain(isBash ? `bash: line 1: kill: (${target}) - No such process` : `sh: can't kill pid ${target}: No such process`);
      // 0 only asks whether the process is there.
      else if (signal !== 0) found.signal(signal);
    }
    return status;
  },
  async wait({ process }, args) {
    const children = [...process.container.processes.values()].filter(({ parent, pid }) => parent === process.pid && (args.length === 1 || args.includes(String(pid))));
    const codes = await process.wait(Promise.all(children.map(({ exit }) => exit)));
    return args.length > 1 ? (codes.at(-1) ?? 127) : 0;
  },
  umask: (_, args, io) => (args.length > 1 ? Promise.resolve(0) : say(io, '0022\n')),
  trap: async () => 0,
  alias: async () => 0,
  ulimit: (_, __, io) => say(io, 'unlimited\n'),
  hash: async () => 0,
  jobs: async () => 0,
};

export function findInPath(process: Process, name: string): string | null {
  const folders = name.includes('/') ? [''] : (process.env.PATH ?? '').split(':').map((folder) => `${folder}/`);
  return folders.map((folder) => `${folder}${name}`).find((path) => {
    const node = process.files.look(process.path(path));
    return node?.type === 'file' && node.mode & 0o111;
  }) ?? null;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v', '\\': '\\' };
const unescape = (text: string) => text.replace(/\\(?:0?([0-7]{1,3})|x([0-9a-f]{1,2})|(.))/gi, (all, octal, hex, char) => (octal ? String.fromCharCode(parseInt(octal, 8)) : hex ? String.fromCharCode(parseInt(hex, 16)) : (ESCAPES[char] ?? all)));

export function echo(args: string[]): string {
  let [end, isEscaped] = ['\n', false];
  while (/^-[neE]+$/.test(args[0] ?? '')) {
    const option = args[0]!;
    if (option.includes('n')) end = '';
    if (option.includes('e')) isEscaped = true;
    args = args.slice(1);
  }
  const text = args.join(' ');
  return (isEscaped ? unescape(text) : text) + end;
}

export function printf(format: string, args: string[]): string {
  let output = '';
  const values = [...args];
  // The format starts again while there are values left.
  do {
    const before = values.length;
    output += unescape(format).replace(/%(%|([-0 +#]*)(\d*|\*)(?:\.(\d+))?([sdiucxXofb]))/g, (all, _, flags = '', width = '', precision, kind) => {
      if (all === '%%') return '%';
      const value = values.shift() ?? '';
      let text = value;
      if (kind === 'd' || kind === 'i' || kind === 'u') text = String(parseInt(value || '0'));
      if (kind === 'x' || kind === 'X') text = kind === 'x' ? parseInt(value || '0').toString(16) : parseInt(value || '0').toString(16).toUpperCase();
      if (kind === 'o') text = parseInt(value || '0').toString(8);
      if (kind === 'f') text = Number(value || 0).toFixed(Number(precision ?? 6));
      if (kind === 'c') text = value.slice(0, 1);
      if (kind === 'b') text = unescape(value);
      if (kind === 's' && precision !== undefined) text = value.slice(0, Number(precision));
      return flags.includes('-') ? text.padEnd(Number(width)) : text.padStart(Number(width), flags.includes('0') && kind !== 's' ? '0' : ' ');
    });
    if (values.length === before) break;
  } while (values.length > 0);
  return output;
}

/** `[ ... ]` */
export function test(process: Process, args: string[]): boolean {
  let at = 0;
  const { files } = process;
  const look = (path: string, follow = true) => (path === '' ? null : files.look(process.path(path), follow));
  const unary: Record<string, (value: string) => boolean> = {
    '-n': (value) => value !== '',
    '-z': (value) => value === '',
    '-e': (path) => look(path) !== null,
    '-f': (path) => look(path)?.type === 'file',
    '-d': (path) => look(path)?.type === 'directory',
    '-L': (path) => look(path, false)?.type === 'symlink',
    '-h': (path) => look(path, false)?.type === 'symlink',
    '-S': (path) => process.container.sockets.has(path),
    '-r': (path) => look(path) !== null,
    '-w': (path) => look(path) !== null && !files.mountAt(process.path(path))?.readOnly,
    '-x': (path) => ((look(path)?.mode ?? 0) & 0o111) !== 0,
    '-s': (path) => { const node = look(path); return node?.type === 'file' ? node.size > 0 : node !== null; },
    '-t': () => process.terminal !== null,
  };
  const binary: Record<string, (a: string, b: string) => boolean> = {
    '=': (a, b) => a === b,
    '==': (a, b) => a === b,
    '!=': (a, b) => a !== b,
    '-eq': (a, b) => Number(a) === Number(b),
    '-ne': (a, b) => Number(a) !== Number(b),
    '-lt': (a, b) => Number(a) < Number(b),
    '-le': (a, b) => Number(a) <= Number(b),
    '-gt': (a, b) => Number(a) > Number(b),
    '-ge': (a, b) => Number(a) >= Number(b),
    '-nt': (a, b) => (look(a)?.modified ?? 0) > (look(b)?.modified ?? 0),
    '-ot': (a, b) => (look(a)?.modified ?? 0) < (look(b)?.modified ?? 0),
  };
  const single = (): boolean => {
    if (args[at] === '!') {
      at++;
      return !single();
    }
    if (args[at] === '(') {
      at++;
      const value = any();
      at++;
      return value;
    }
    const compare = binary[args[at + 1] ?? ''];
    if (compare && at + 2 < args.length) {
      at += 3;
      return compare(args[at - 3]!, args[at - 1]!);
    }
    const check = unary[args[at] ?? ''];
    if (check && at + 1 < args.length) {
      at += 2;
      return check(args[at - 1]!);
    }
    return (args[at++] ?? '') !== '';
  };
  const both = (): boolean => {
    let value = single();
    while (args[at] === '-a' || args[at] === '&&') value = (at++, single()) && value;
    return value;
  };
  const any = (): boolean => {
    let value = both();
    while (args[at] === '-o' || args[at] === '||') value = (at++, both()) || value;
    return value;
  };
  return any();
}

// --- The program --------------------------------------------------------------------------

export const sh: Main = async (process) => {
  const args = process.args.slice(1);
  process.memory = process.name === 'bash' ? 3_600_000 : 1_100_000;
  let isLogin = process.args[0]!.startsWith('-');
  let command: string | null = null;
  const options: string[] = [];
  while (/^[-+]\w/.test(args[0] ?? '') || args[0] === '--') {
    const option = args.shift()!;
    if (option === '--') break;
    if (option === '-l' || option === '--login') isLogin = true;
    else if (option.includes('c')) {
      command = args[0] === '--' ? (args.shift(), args.shift() ?? '') : (args.shift() ?? '');
      options.push(option.replace(/[cil]/g, ''));
      break;
    } else options.push(option);
  }
  const start = (name: string, positional: string[]) => {
    const shell = new Shell(process, name, positional);
    for (const option of options) for (const letter of option.slice(1)) shell.setOption(letter, option[0] === '-');
    return shell;
  };
  if (command !== null) {
    const shell = start(process.name, args.slice(1));
    // `$0` can be set, but Docker's clients only write `--` there.
    return shell.runScript(command);
  }
  if (args.length > 0) {
    const path = process.path(args[0]!);
    if (process.files.look(path)?.type !== 'file') {
      await process.complain(process.name === 'bash' ? `bash: ${args[0]}: No such file or directory\n` : `sh: can't open '${args[0]}': No such file or directory\n`);
      return process.name === 'bash' ? 127 : 2;
    }
    return start(args[0]!, args.slice(1)).runScript(process.files.readText(path));
  }
  if (process.stdin instanceof Terminal) return interact(process, start(process.name, []), isLogin);
  // A script from standard input.
  let source = '';
  for (let data = await process.read(); data; data = await process.read()) source += decoder.decode(data, { stream: true });
  return start(process.name, []).runScript(source);
};

async function interact(process: Process, shell: Shell, isLogin: boolean): Promise<number> {
  const terminal = process.terminal!;
  const { hostname } = process.container.spec;
  const prompt = () => {
    const home = shell.variables.get('HOME') ?? '/';
    const folder = process.cwd === home && home !== '/' ? '~' : process.cwd;
    const sign = process.user.uid === 0 ? '#' : '$';
    return process.name === 'bash' ? `${process.user.name}@${hostname}:${folder}${sign} ` : isLogin ? `${hostname}:${folder}${sign} ` : `${folder} ${sign} `;
  };
  let source = '';
  terminal.onInterrupt = () => {
    if (shell.running.length > 0) return shell.running.forEach((child) => child.signal(SIGNALS.INT!));
    source = '';
    process.background(process.print(`\n${prompt()}`));
  };
  process.on(['INT', 'TERM', 'QUIT'], () => {});
  for (;;) {
    await process.print(source ? '> ' : prompt());
    const line = await process.read();
    if (!line) {
      await process.print(process.name === 'bash' ? 'exit\n' : '\n');
      return shell.status;
    }
    source += decoder.decode(line);
    try {
      parseShell(source);
    } catch (error) {
      if (error instanceof ShellSyntaxError && error.isIncomplete) continue;
    }
    const script = source;
    source = '';
    if (!script.trim()) continue;
    if (/^\s*exit\b/.test(script)) return Number(/\d+/.exec(script)?.[0] ?? shell.status);
    await shell.runScript(script);
  }
}
