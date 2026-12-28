// The command from dev.run and the shell that takes its place share one terminal.
// Only the command's last lines can go to the failure message.

import { CONTROLS } from './session.ts';

export type RunProblem = { reason: string; lines: string };
export type RunResult = RunProblem | 'again' | null;

export const failureOf = (text: string, name: string, { reason, lines }: RunProblem): string =>
  [`“${text}” failed in ${name}. ${reason}`, lines].filter(Boolean).join('\n');

/** VS Code asks the page to create the terminal asynchronously. A short command can end
 * before the extension has asked for the result. Keep it until both sides have arrived. */
export class Starts {
  readonly #waiting = new Map<string, Start>();

  prepare(text: string): string {
    const id = crypto.randomUUID();
    this.#waiting.set(id, new Start(id, text));
    return id;
  }

  take(id: string): Start | undefined {
    const start = this.#waiting.get(id);
    if (!start || start.taken) return;
    start.taken = true;
    return start;
  }

  async result(id: string, opened: boolean): Promise<RunResult> {
    const start = this.#waiting.get(id);
    if (!opened) {
      // After the page has started it, the terminal owns the result, even if VS Code reports a close first.
      if (start && !start.taken) {
        start.closed();
        this.#waiting.delete(id);
      }
      return null;
    }
    if (!start) throw new Error('The page has lost the result of the start command.');
    try {
      return await start.result.promise;
    } finally {
      this.#waiting.delete(id);
    }
  }
}

export class Start {
  readonly result = Promise.withResolvers<RunResult>();
  readonly text: string;
  reportExit?: (code: number, problem: RunProblem) => Promise<boolean> | undefined;
  taken = false;
  interrupted = false;
  readonly command: string[];
  readonly #mark: string;
  #pending = '';
  #tail = '';

  constructor(id: string, text: string) {
    this.text = text;
    // Keep the shell, its directory, exports and pending input. The shell reports the status in a private
    // application program command (ESC _ ... ESC \). It never reaches the terminal or the error message.
    this.#mark = `\x1b_${id}:`;
    // Save stdout around the command, even for "exec >run.log". Close that copy while the command
    // runs so it can use the same descriptor itself. Stop tracing before writing the report.
    this.command = ['/bin/sh', '-c', `trap : INT
{
  {
${text}
  } 9>&-
  set -- "$?"
  set +x
  command printf '\\033_${id}:%d\\033\\\\' "$1" >&9
} 9>&1
trap - INT
[ -x /bin/bash ] && exec /bin/bash
exec /bin/sh`];
  }

  /** The report can straddle reads, or share a read with the first prompt. */
  output(chunk: string, interrupted = this.interrupted): { text: string; shell?: string } {
    const all = this.#pending + chunk;
    const mark = all.indexOf(this.#mark);
    const esc = all.lastIndexOf('\x1b');
    let end = all.length;
    if (mark >= 0) {
      const rest = all.slice(mark + this.#mark.length);
      const code = /^(\d{1,3})\x1b\\/.exec(rest);
      if (code) {
        const before = all.slice(0, mark);
        this.#tail = (this.#tail + before).slice(-2048);
        this.finished(Number(code[1]), interrupted);
        const shell = rest.slice(code[0].length);
        return { text: before + shell, shell };
      }
      if (rest.length < 5) end = mark;
    } else if (esc >= 0 && this.#mark.startsWith(all.slice(esc))) end = esc;
    this.#pending = all.slice(end);
    const text = all.slice(0, end);
    this.#tail = (this.#tail + text).slice(-2048);
    return { text };
  }

  finished(code: number | null, interrupted: boolean, ended = false): void {
    // Ctrl+C is a request to end it, and the shell is there for the next command.
    if (code === 0 || (interrupted && code === 130)) this.result.resolve(null);
    else this.failed(code === null ? 'There is no exit status.' : `Exit code ${code}.`, ended ? code : null);
    this.#tail = '';
  }

  failed(reason: string, code: number | null = null): void {
    const lines = this.#tail.trim().split(/[\r\n]+/).map((line) => line.replace(CONTROLS, '').trim()).filter(Boolean).slice(-3).map((line) => line.slice(-160)).join('\n');
    if (code !== null && this.reportExit) {
      try {
        const answer = this.reportExit(code, { reason, lines });
        if (answer) return this.result.resolve(answer.then<RunResult>((retry) => retry ? 'again' : null));
      } catch (error) {
        reason += ` Could not show the terminal error. ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    this.result.resolve({ reason, lines });
  }

  closed(): void {
    this.result.resolve(null);
  }
}
