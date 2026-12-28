// A program in a terminal, from the moment that somebody opens it until it is closed. VS Code's side of it is in
// editor/overlay/src/vs/code/browser/chromeExtension/terminals.ts.

import type { Start } from './start.ts';
import { ConnectionError, type Session } from '@cauldron/api-client';
import type { TerminalProgram, TerminalWrite } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';

export interface Size {
  width: number;
  height: number;
}

/** What runs in it, and where. */
export interface Program {
  /** Another page can find it with this number. */
  id?: number;
  /** What `CAULDRON_TERMINAL` says in it. */
  mark?: string;
  /** A live shell can attach again when the page replaces this client. Only its connection ends. */
  engine?(): { readonly gone?: AbortSignal; readonly suspension?: AbortSignal };
  /** Also gets it ready, which can take a while. `signal` ends when somebody closes the terminal before. */
  start(size: Size, signal: AbortSignal, resumed?: boolean): Promise<Session>;
  /**
   * For a program that can begin with questions. What somebody types before there is anything to read is meant for
   * its prompt, and is no answer. So it comes when this resolves, and without Enter.
   */
  isReady?: Promise<unknown>;
  /** A start command has a result of its own. The next program in the terminal is a shell. */
  beforeShell?: Start;
  /** For the tab. It can be another one after the start. */
  title: string;
  /** Of the machine, and not of the container. */
  pid(): Promise<number>;
  folder(): string;
  resize(size: Size): Promise<void>;
  /** After its end. */
  exitCode(): Promise<number | null>;
  /**
   * After its end, for what ends only because its container does. The terminal stays, and `start` comes again when
   * `ready` resolves. If that fails, or without an answer, this was the end.
   */
  pause?(signal: AbortSignal): Promise<{ text: string; ready: Promise<void> } | undefined>;
  signal(name: string): Promise<void>;
  /** Called before sending typed bytes to the program (e.g. pre-prompt snapshot for agents). */
  beforeInput?(bytes: Uint8Array): Promise<void> | void;
  /** When somebody closes the terminal. */
  close(): Promise<void>;
}

/** What the terminal says until the program runs, if it takes longer than people wait without wondering. */
export interface Waiting {
  text: string;
  /** Once the program is there. */
  welcome?(): string | undefined;
}

const PATIENCE = 300;

/**
 * Keys that come before a shell has its prompt appear twice: Linux shows them at once, and the shell shows them
 * again. A shell can also take the first keys as part of the terminal's reply. Let it settle after that reply,
 * or after its first output if it asks nothing. Some programs never say anything.
 */
const SETTLES = 100;
const SILENT = 2000;

/** There is no such program, or it could not start. The code is the same in Docker and in shells. */
const NOT_STARTED = [126, 127];
/** In characters. Whatever has written more has worked. */
const LONGEST_REASON = 1000;

/** What a terminal says by itself when a program asks for its colors, its size and so on. */
const ANSWER = /^\x1b(?:[P\]_]|\[[?>=]?[\d;:]*\$?[cnRtyuIO]$)/;

/** The terminal reports its cursor position in reply to either form of this request. */
const CURSOR = /\x1b\[\??6n/;
const REPORT = /^\x1b\[\??\d+;\d+(;\d+)?R$/;

/** Enter, arrows and so on. */
export const CONTROLS = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[P\]_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[\0-\x1f\x7f]/g;
/** So many characters are more than an echo or the name of a program. */
const READABLE = 20;

/**
 * Nobody else cleans up behind a program that was killed: the second screen, the mouse, pasting, colors and the cursor.
 * To leave the second screen also moves the cursor to where it was saved. Each screen has its own place for that, so
 * saving it before changes nothing for a program without a second screen.
 */
const TIDY = '\x1b7\x1b[?1049l\x1b[?1000;1002;1003;1004;1006;2004l\x1b[!p\x1b[?25h';

const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
const sleep = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time));

/** A new program has a writer of its own. An old one may still be waiting for a write when it stops. */
interface Keyboard {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  ready: boolean;
  /** The tail of the opening prompt, up to its cursor query or the first command. */
  prompt?: string;
  release?: () => void;
  report?: PromiseWithResolvers<{ sent: Promise<void> }>;
}

interface Input {
  bytes: Uint8Array;
  canWrite?: () => boolean;
  skipped?: boolean;
}

export class TerminalSession implements TerminalProgram {
  readonly id: number;
  readonly mark: string | undefined;
  readonly title: string;
  readonly started: TerminalProgram['started'];
  onRestart?: TerminalProgram['onRestart'];
  readonly output: ReadableStream<string>;
  readonly ended: Promise<number>;
  readonly #program: Program;
  readonly #waiting?: Waiting;
  readonly #closing = new AbortController();
  readonly #end: AbortSignal;
  /** The next shell gets what this one did not take. */
  readonly #typing = new WritableStream<Input>(
    { write: (input) => this.#giveKey(input) },
    { highWaterMark: 1 << 20, size: ({ bytes }) => bytes.byteLength },
  ).getWriter();
  #resume?: () => void;
  #keyboard?: Keyboard;
  readonly #text = new TextEncoder();
  /** Keys that came too early for the program, see `Program.ready`. */
  #early: string[] | undefined;
  /** What the program has shown until then. */
  #seen = '';
  /** Resolves with the early keys. */
  readonly #readable = Promise.withResolvers<string>();
  #size: Size;
  #isRunning = false;
  #hasStarted = false;
  #hasTyped = false;

  /** `gone` ends together with the engine. */
  constructor(program: Program, size: Size, gone?: AbortSignal, waiting?: Waiting) {
    this.id = program.id ?? 0;
    this.mark = program.mark;
    this.title = program.title;
    this.#program = program;
    this.#size = size;
    this.#waiting = waiting;
    this.#end = gone && !program.engine ? AbortSignal.any([this.#closing.signal, gone]) : this.#closing.signal;
    const started = Promise.withResolvers<Awaited<TerminalProgram['started']>>();
    const ended = Promise.withResolvers<number>();
    this.started = started.promise;
    this.ended = ended.promise;
    // Whoever is interested asks for them.
    this.started.catch(() => {});
    this.#holdKeys(program);
    this.ended.catch(started.reject);
    this.output = streamOf(this.#run((process) => {
      if (this.#hasStarted) this.onRestart?.(process);
      else started.resolve(process);
      this.#hasStarted = true;
    }, ended));
  }

  write(data: string | Uint8Array, receipt?: TerminalWrite): void {
    const isAnswer = typeof data === 'string' && ANSWER.test(data);
    this.#hasTyped ||= !isAnswer;
    const keyboard = this.#keyboard;
    if (receipt?.canWrite && (!keyboard?.ready || this.#early || this.#end.aborted)) {
      receipt.written(false);
      return;
    }
    if (this.#early && !isAnswer) {
      this.#early.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      receipt?.written(false);
      return;
    }
    const bytes = typeof data === 'string' ? this.#text.encode(data) : data;
    const input: Input = { bytes, canWrite: receipt?.canWrite };
    let sent: Promise<void>;
    if (keyboard?.report && isAnswer) {
      // While the prompt asks for the cursor, only the terminal's own replies can go ahead of the keys.
      sent = this.#send(keyboard, bytes);
      if (REPORT.test(data)) keyboard.report.resolve({ sent });
    } else sent = this.#typing.write(input);
    // Detach releases the queue too, even when the writer never accepted the bytes.
    if (receipt) void sent.then(
      () => receipt.written(!input.skipped && !!keyboard && this.#keyboard === keyboard && keyboard.ready && !this.#end.aborted),
      () => receipt.written(false),
    );
  }

  async #send(keyboard: Keyboard, bytes: Uint8Array): Promise<void> {
    try {
      await keyboard.writer.write(bytes);
    } catch {
      // A program can close its input and still have more to show. Keep the rest for its successor.
      keyboard.ready = false;
    }
  }

  /** The stream offers one key at a time. A stopped program need not finish its last write. */
  async #giveKey(input: Input): Promise<void> {
    const { bytes } = input;
    while (!this.#keyboard?.ready || this.#keyboard.report) {
      if (this.#end.aborted) return;
      await new Promise<void>((resolve) => (this.#resume = resolve));
    }
    const keyboard = this.#keyboard;
    if (keyboard.prompt !== undefined && (bytes.includes(13) || bytes.includes(10))) keyboard.prompt = undefined;
    if (this.#program.beforeShell && bytes.length === 1 && bytes[0] === 3) this.#program.beforeShell.interrupted = true;
    if (this.#program.beforeInput) await this.#program.beforeInput(bytes);
    if (keyboard !== this.#keyboard) return;
    if (input.canWrite && !input.canWrite()) {
      input.skipped = true;
      return;
    }
    const stopped = new Promise<void>((resolve) => (keyboard.release = resolve));
    await Promise.race([this.#send(keyboard, bytes), stopped]);
    keyboard.release = undefined;
  }

  #detach(): void {
    const keyboard = this.#keyboard;
    this.#keyboard = undefined;
    keyboard?.release?.();
    keyboard?.writer.releaseLock();
    if (this.#end.aborted) this.#resume?.();
  }

  resize(width: number, height: number): void {
    this.#size = { width, height };
    if (this.#isRunning) this.#program.resize(this.#size).catch(() => {});
  }

  signal(name: string): void {
    if (name === 'SIGINT' && this.#program.beforeShell) this.#program.beforeShell.interrupted = true;
    this.#program.signal(name).catch(() => {});
  }

  close(): void {
    this.#closing.abort();
    this.#program.close().catch(() => {});
  }

  leave(): void {
    this.#closing.abort();
  }

  #holdKeys({ isReady }: Program): void {
    if (!isReady) return;
    this.#early = [];
    void Promise.all([this.#readable.promise, isReady]).then(([early]) => {
      const text = early.replace(CONTROLS, '');
      if (text) this.write(text);
    }, () => {});
  }

  #look(output: string): void {
    if (!this.#early) return;
    this.#seen += output.replace(CONTROLS, '').trim();
    if (this.#seen.length < READABLE) return;
    this.#readable.resolve(this.#early.join(''));
    this.#early = undefined;
  }

  async #cursorReport(keyboard: Keyboard, identified: Promise<number>): Promise<void> {
    const reply = Promise.withResolvers<{ sent: Promise<void> }>();
    keyboard.report = reply;
    // Until VS Code knows the process it cannot answer, however early the program asked.
    await identified;
    if (this.#keyboard !== keyboard) return;
    const answer = await Promise.race([reply.promise, sleep(SILENT)]);
    if (answer) {
      // The time allowed to answer says nothing about when the program can receive it.
      await answer.sent;
      await sleep(SETTLES);
    }
    if (this.#keyboard !== keyboard) return;
    keyboard.report = undefined;
    this.#resume?.();
  }

  /** Everything that the terminal shows. */
  async *#run(onStarted: (process: Awaited<TerminalProgram['started']>) => void, ended: PromiseWithResolvers<number>): AsyncGenerator<string> {
    const stop = () => {
      this.#program.beforeShell?.closed();
      this.#detach();
    };
    try {
      let resumed = false;
      for (;;) {
        const client = this.#program.engine?.();
        const engine = client?.gone;
        const signal = engine ? AbortSignal.any([engine, this.#end]) : this.#end;
        signal.addEventListener('abort', stop, { once: true });
        try {
          if (!(yield* this.#runOnce(onStarted, signal, resumed))) break;
          resumed = false;
        } catch (error) {
          if (!engine || this.#end.aborted) throw error;
          // A single request can fail on a healthy engine. Only Suspend can close the port ahead of Resume.
          if (!engine.aborted && error instanceof ConnectionError && client.suspension) {
            const decision = AbortSignal.any([signal, client.suspension]);
            if (!decision.aborted) await new Promise<void>((resolve) => decision.addEventListener('abort', () => resolve(), { once: true }));
          }
          this.#end.throwIfAborted();
          if (!engine.aborted || engine === this.#program.engine?.().gone) throw error;
          resumed = true;
        } finally {
          signal.removeEventListener('abort', stop);
        }
      }
      const start = this.#program.beforeShell;
      const code = await this.#program.exitCode().catch((error) => {
        // After the end of the engine, nobody can know it, and that is no failure of the command.
        if (start && !this.#end.aborted) throw error;
        return 0;
      });
      if (!this.#end.aborted) start?.finished(code, start.interrupted, true);
      ended.resolve(code ?? 0);
    } catch (error) {
      if (this.#end.aborted) {
        this.#program.beforeShell?.closed();
        // Not the signal's own error. That has a number as its code, and VS Code would call it a failure to launch.
        ended.reject(new Error('Cauldron’s engine has ended.', { cause: error }));
      } else {
        this.#program.beforeShell?.failed(error instanceof Error ? error.message : String(error));
        ended.reject(error);
        // Release keys queued for a prompt that will never return.
        if (this.#program.engine) {
          this.#closing.abort();
          this.#resume?.();
        }
      }
    }
  }

  /** Returns whether it begins again. */
  async *#runOnce(onStarted: (process: Awaited<TerminalProgram['started']>) => void, signal: AbortSignal, resumed: boolean): AsyncGenerator<string, boolean> {
    let pid = 0;
    let announced = resumed && this.#hasStarted;
    const started = () => {
      if (!announced) onStarted({ pid, folder: this.#program.folder(), title: this.#program.title });
      announced = true;
    };
    try {
      const size = this.#size;
      const starting = this.#program.start(size, signal, resumed);
      const isSlow = !resumed && this.#waiting && (await Promise.race([starting.then(() => false), sleep(PATIENCE).then(() => true)]));
      if (isSlow) yield dim(this.#waiting!.text);
      const { input, output } = await starting;
      this.#isRunning = true;
      if (size !== this.#size) this.#program.resize(this.#size).catch(() => {});
      // The terminal is as if nothing had been there.
      if (isSlow) yield '\r\x1b[2K';
      const welcome = this.#waiting?.welcome?.();
      if (welcome) yield `${dim(welcome)}\r\n`;

      signal.throwIfAborted();
      let keyboard: Keyboard = { writer: input.getWriter(), ready: resumed, prompt: resumed ? undefined : '' };
      this.#keyboard = keyboard;
      const identified = this.#program.pid().catch(() => 0).then((id) => (pid = id));
      let first = Promise.withResolvers<void>();
      let asked = Promise.withResolvers<void>();
      const begin = async (keyboard: Keyboard) => {
        // VS Code holds even the terminal's own replies until it knows the process.
        const quiet = first.promise.then(() => sleep(SETTLES));
        await Promise.race([asked.promise, quiet, sleep(SILENT)]);
        await identified;
        if (this.#keyboard !== keyboard) return;
        started();
        keyboard.ready = true;
        this.#resume?.();
      };
      if (resumed) {
        // The picture starts at the top of a blank terminal. Its prompt has already received its answers.
        yield '\x18\x1bc';
        this.#resume?.();
        void identified.then(started);
      } else void begin(keyboard);
      const decoder = new TextDecoder();
      let shown = '';
      for await (const { data } of output) {
        const raw = decoder.decode(data, { stream: true });
        const report = this.#program.beforeShell?.output(raw);
        if (report?.shell !== undefined) {
          this.#program.beforeShell = undefined;
          first.resolve();
          this.#detach();
          // A new prompt on the same stream has its own cursor query and may already have keys waiting.
          keyboard = { writer: input.getWriter(), ready: false, prompt: '' };
          this.#keyboard = keyboard;
          first = Promise.withResolvers<void>();
          asked = Promise.withResolvers<void>();
          void begin(keyboard);
          shown = '';
        }
        const text = report?.shell ?? report?.text ?? raw;
        if (report && !text) {
          if (report.text) yield report.text;
          continue;
        }
        first.resolve();
        this.#look(text);
        if (shown.length <= LONGEST_REASON) shown += text;
        // A banner, or Linux echoing a letter, can precede the first prompt by seconds.
        if (keyboard.prompt !== undefined) {
          const prompt = keyboard.prompt + text;
          if (CURSOR.test(prompt)) {
            void this.#cursorReport(keyboard, identified);
            asked.resolve();
            keyboard.prompt = undefined;
          } else {
            // A request of up to five characters can straddle two reads.
            keyboard.prompt = prompt.slice(-4);
          }
        }
        yield report?.text ?? text;
      }
      if (this.#program.engine) signal.throwIfAborted();
      first.resolve();
      // The terminal closes now. So whoever opened it would never see why. How long it took says nothing on a busy
      // computer, but whoever has typed something had a shell, and its last command can have such a code too.
      const reason = shown.length <= LONGEST_REASON ? shown.replace(CONTROLS, ' ').trim() : '';
      const code = (!this.#program.beforeShell && !this.#hasTyped && reason && (await this.#program.exitCode().catch(() => 0))) || 0;
      if (NOT_STARTED.includes(code)) throw Object.assign(new Error(reason), { code });
    } finally {
      this.#isRunning = false;
      // Detach before showing the notice. Neither a lookup nor an unfinished write can hold up a restart.
      this.#detach();
    }
    const pause = await this.#program.pause?.(signal);
    if (!pause) {
      // A program can finish before the lookup of its process number.
      started();
      return false;
    }
    const isBack = pause.ready.then(() => true, () => false);
    yield `${TIDY}\r\n${dim(pause.text)}`;
    const goesOn = await isBack;
    if (goesOn) yield '\r\x1b[2K';
    else started();
    return goesOn;
  }
}

function streamOf(parts: AsyncGenerator<string>): ReadableStream<string> {
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await parts.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await parts.return(undefined);
    },
  });
}
