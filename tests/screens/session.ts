// One interactive session: a program in a terminal, and what a person does with it.
import { join } from 'node:path';
import { testsFolder } from '../src/paths.ts';
import type { Command, Container, Place, Program } from './places.ts';
import { Screen, type Size } from './screen.ts';

export interface Session {
  image: string;
  /** Without it, a shell that shows `$ ` as its prompt. */
  run?: string[];
  env?: string[];
  size?: Size;
  /** Files of `tests`, by the paths where the container has them. */
  files?: Record<string, string>;
  /** Replaces what is different each time. It is best to keep the length. */
  hide?: [what: RegExp, by: string][];
  /** Lines whose colors are different each time, such as those with a meter. */
  plain?: RegExp;
  /** The lines after this one can come in any order, such as those of `top`. */
  unordered?: RegExp;
  steps: Step[];
}

export interface Step {
  type?: string;
  resize?: Size;
  /** Starts this with `docker exec -it`, and shows it from now on. */
  exec?: string[];
  /** What has to be on the screen before the step is done. Only needed if a program is slow. */
  until?: string | RegExp;
  /** The program ends in this step. */
  ends?: boolean;
  /** It uses the processor all the time after this step. */
  isBusy?: boolean;
}

const SIZE: Size = { width: 80, height: 24 };

/** Every step ends in this time, also when the PC is busy. */
const LIMIT = 180_000;

/**
 * Nobody types faster than this after a program has done something. BusyBox asks the terminal where the cursor is, and
 * may throw away what it finds in the 50 ms after it has read the answer.
 */
const REACTION = 100;

class Player {
  readonly #container: Container;
  readonly #session: Session;
  #size: Size;
  #program!: Program;
  #screen!: Screen;
  #changed = performance.now();
  #end: number | null = null;
  #wake = (): void => {};

  constructor(container: Container, session: Session) {
    this.#container = container;
    this.#session = session;
    this.#size = session.size ?? SIZE;
    this.#show(container.program);
  }

  #show(program: Program): void {
    const screen = new Screen(this.#size, (text) => program.type(text));
    const changed = (): void => {
      if (this.#program !== program) return;
      this.#changed = performance.now();
      this.#wake();
    };
    this.#program = program;
    this.#screen = screen;
    this.#end = null;
    program.follow(async (output) => {
      await screen.write(output);
      changed();
    }).then((code) => {
      if (this.#program === program) this.#end = code;
      changed();
    }, () => changed());
  }

  async perform({ type, resize, exec }: Step): Promise<void> {
    if (exec) this.#show(await this.#container.exec(exec, [], this.#size));
    if (resize) {
      this.#size = resize;
      this.#screen.resize(resize);
      await this.#program.resize(resize);
    }
    this.#changed = performance.now();
    if (type !== undefined) this.#program.type(this.#screen.keysFor(type));
  }

  describe(): string {
    const { hide = [], plain, unordered } = this.#session;
    const change = (text: string[]): string[] => {
      const lines = text.map((line) => hide.reduce((line, [what, by]) => line.replace(what, by), line));
      const start = unordered ? lines.findIndex((line) => unordered.test(line)) + 1 : 0;
      return start ? [...lines.slice(0, start), ...lines.slice(start).sort().reverse()] : lines;
    };
    return this.#screen.describe(change, plain) + (this.#end === null ? '' : `\n(ended with ${this.#end})`);
  }

  /** Is everything there that the step waits for? */
  isDone({ until, ends }: Step): boolean {
    if (ends && this.#end === null) return false;
    if (until === undefined) return true;
    const text = this.#screen.lines().join('\n');
    return typeof until === 'string' ? text.includes(until) : until.test(text);
  }

  isQuiet(ms: number): boolean {
    return performance.now() - this.#changed >= ms;
  }

  /** Waits until a step is over: nothing changes any more, and all programs wait for longer than a moment. */
  async finish(step: Step, quiet: number): Promise<void> {
    const start = performance.now();
    let state = 'busy', wasOver = false;
    while (performance.now() < start + LIMIT) {
      await this.wait(() => this.isDone(step) && this.isQuiet(quiet), LIMIT);
      const before = this.#changed;
      state = await this.#container.state();
      const isIdle = step.isBusy || state === 'idle' || (state === 'ended' && this.#end !== null);
      const isOver = isIdle && this.isDone(step) && this.#changed === before;
      if (isOver && wasOver) return;
      wasOver = isOver;
      await new Promise((resolve) => setTimeout(resolve, REACTION));
    }
    throw new Error(`After "${nameOf(step)}", the container is ${state}, and this never came: ${step.until ?? 'the end'}\n${this.describe()}`);
  }

  /** Waits until this is true, and looks after each output. Returns whether it has become true. */
  async wait(condition: () => boolean, limit: number): Promise<boolean> {
    const until = performance.now() + limit;
    while (!condition()) {
      if (performance.now() > until) return false;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#wake = resolve;
      const timer = setTimeout(resolve, 50);
      await promise;
      clearTimeout(timer);
    }
    return true;
  }
}

function commandOf({ image, run, env = [], files = {} }: Session): Command {
  const paths = Object.entries(files).map(([to, from]) => [to, join(testsFolder, from)]);
  return { image, args: run ?? ['sh'], env: run ? env : ['PS1=$ ', ...env], files: Object.fromEntries(paths) };
}

async function play<T>(place: Place, session: Session, show: (player: Player) => Promise<T>): Promise<T> {
  const container = await place.start(commandOf(session), session.size ?? SIZE);
  try {
    return await show(new Player(container, session));
  } finally {
    await container.close();
  }
}

/** The start of the program counts as the first step. */
export const stepsOf = ({ steps }: Session): Step[] => ('type' in steps[0] || 'exec' in steps[0] || 'resize' in steps[0] ? [{}, ...steps] : steps);

export const nameOf = ({ type, resize, exec }: Step): string => {
  if (exec) return `exec ${exec.join(' ')}`;
  if (resize) return `resize ${resize.width}x${resize.height}`;
  return type === undefined ? 'start' : `type ${JSON.stringify(type)}`;
};

/**
 * Returns the screen after each step. It is finished when nothing has changed for `quiet` ms, and
 * all programs wait. The VM with Docker sometimes stands still for seconds. `show` gets each screen at once.
 */
export function record(place: Place, session: Session, quiet: number, show?: (step: Step, screen: string) => void): Promise<string[]> {
  return play(place, session, async (player) => {
    const screens: string[] = [];
    for (const step of stepsOf(session)) {
      await player.perform(step);
      await player.finish(step, quiet);
      screens.push(player.describe());
      show?.(step, screens.at(-1)!);
    }
    return screens;
  });
}

export interface Difference {
  step: string;
  expected: string;
  found: string;
}

/** Returns after which steps the screen is not as expected, and does not become so within `limit` ms either. */
export function compare(place: Place, session: Session, expected: string[], limit: number): Promise<Difference[]> {
  return play(place, session, async (player) => {
    const differences: Difference[] = [];
    for (const [index, step] of stepsOf(session).entries()) {
      await player.perform(step);
      await player.finish(step, REACTION);
      if (await player.wait(() => player.describe() === expected[index], limit)) continue;
      differences.push({ step: nameOf(step), expected: expected[index], found: player.describe() });
    }
    return differences;
  });
}

export const formatOne = (step: Step, screen: string): string => `=== ${nameOf(step)}\n${screen}\n`;

export const format = (session: Session, screens: string[]): string =>
  stepsOf(session).map((step, index) => formatOne(step, screens[index])).join('');

export const parse = (text: string): string[] =>
  text.split(/^=== .*\n/m).slice(1).map((screen) => screen.replace(/\n$/, ''));
