// A terminal to type into, with a screen to look at. The screen is xterm.js, as in the editor.
import xterm from '@xterm/headless';
import type { DockerClient } from '../../../extension/api-client/src/index.ts';
import { attach, call } from '../../../tests/src/docker.ts';
import { Container, type Files } from './container.ts';

export const ROWS = 24;
export const COLUMNS = 80;

/** What is at the other end of the terminal. */
interface Program {
  type(text: string): void;
  stop(): unknown;
}

export class Screen {
  readonly #terminal = new xterm.Terminal({ rows: ROWS, cols: COLUMNS, allowProposedApi: true, scrollback: 1000 });
  readonly #waiting = new Set<() => void>();
  #program!: Program;
  /** Reads a file of the container, if it is one of ours. */
  read!: (path: string) => Promise<Uint8Array>;
  /** What the kernel or a worker had to say. */
  readonly log: string[] = [];
  /** Everything that was printed, with all control characters. */
  output = '';

  private constructor() {
    // Programs can ask the terminal something, such as where the cursor is. Alpine's shell does, and ours does not.
    this.#terminal.onData((answer) => this.type(answer));
  }

  /** Opens a terminal in our kernel. */
  static async start(files: Files, args: string[], env: string[]): Promise<Screen> {
    const screen = new Screen();
    const container = await Container.start({
      files,
      args,
      env,
      onOutput: (bytes: Uint8Array) => screen.#show(bytes),
      onLog: (text: string) => screen.log.push(text),
    });
    screen.#program = container;
    screen.read = (path) => container.read(path);
    await container.resize(ROWS, COLUMNS);
    return screen;
  }

  /** Opens the terminal in a container of our engine, as the editor does. */
  static async inEngine(docker: DockerClient, image: string): Promise<Screen> {
    const screen = new Screen();
    const { Id } = await docker.containers.create({
      Image: image,
      Tty: true,
      OpenStdin: true,
      HostConfig: { AutoRemove: true, Binds: ['/var/run/docker.sock:/var/run/docker.sock'], ConsoleSize: [ROWS, COLUMNS] },
    });
    const { input, output } = await docker.containers.attach(Id);
    const reading = (async () => {
      for await (const { data } of output) screen.#show(data);
    })();
    reading.catch(() => {});
    const keys = input.getWriter();
    screen.#program = {
      type: (text) => void keys.write(Buffer.from(text)).catch(() => {}),
      stop: () => docker.containers.remove(Id, { force: true }).catch(() => {}),
    };
    await docker.containers.start(Id);
    return screen;
  }

  /** Opens one in a container of real Docker. */
  static async inDocker(image: string, name: string, args: string[]): Promise<Screen> {
    const screen = new Screen();
    await call('POST', `/containers/create?name=${name}`, {
      Image: image,
      Entrypoint: args,
      Tty: true,
      OpenStdin: true,
      HostConfig: { AutoRemove: true, NetworkMode: 'none', ConsoleSize: [ROWS, COLUMNS] },
    });
    const socket = await attach(name);
    socket.on('data', (bytes: Buffer) => screen.#show(bytes)).on('error', () => {});
    screen.#program = {
      type: (text) => socket.write(text),
      stop: async () => {
        socket.destroy();
        await call('DELETE', `/containers/${name}?force=1`).catch(() => {});
      },
    };
    await call('POST', `/containers/${name}/start`);
    return screen;
  }

  #show(bytes: Uint8Array): void {
    this.output += Buffer.from(bytes).toString('latin1');
    this.#terminal.write(bytes.slice(), () => {
      for (const look of this.#waiting) look();
    });
  }

  type(text: string): void {
    this.#program.type(text);
  }

  /** The lines that have text, also those that have left the screen. */
  get lines(): string[] {
    const { active } = this.#terminal.buffer;
    const lines = Array.from({ length: active.length }, (_, index) => active.getLine(index)!.translateToString(true));
    while (lines.length && !lines.at(-1)) lines.pop();
    return lines;
  }

  /** The line with the cursor, up to the cursor. */
  get line(): string {
    const { active } = this.#terminal.buffer;
    return active.getLine(active.baseY + active.cursorY)!.translateToString(false, 0, active.cursorX);
  }

  /** The color of the text at the last place where it is on the screen. -1 is the usual one. */
  colorOf(text: string): number | undefined {
    const { active } = this.#terminal.buffer;
    for (let y = active.length - 1; y >= 0; y--) {
      const line = active.getLine(y)!;
      const x = line.translateToString(true).lastIndexOf(text);
      if (x >= 0) return line.getCell(x)!.isFgDefault() ? -1 : line.getCell(x)!.getFgColor();
    }
    return undefined;
  }

  /** Waits until the screen looks like this. */
  async until(looksRight: (screen: Screen) => boolean, what: string, seconds = 20): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const look = () => looksRight(this) && resolve();
    const timer = setTimeout(() => {
      const log = this.log.length ? `\n--- log\n${this.log.join('\n')}` : '';
      reject(new Error(`Waited ${seconds} seconds for ${what}. The screen:\n${this.lines.join('\n')}|${log}`));
    }, seconds * 1000);
    this.#waiting.add(look);
    look();
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(look);
    }
  }

  /** Waits for the prompt, with this in front of the cursor. */
  prompt(before = 'cauldron ~ # ', seconds?: number): Promise<void> {
    return this.until(({ line }) => line === before, `the prompt ${JSON.stringify(before)}`, seconds);
  }

  /** Runs a command, waits for the next prompt, and returns the lines that it printed. */
  async run(command: string, prompt?: string): Promise<string[]> {
    const before = this.lines.length;
    this.type(`${command}\r`);
    await this.until(({ lines }) => lines.length > before, 'the next line');
    await this.prompt(prompt);
    return this.lines.slice(before, -1);
  }

  async stop(): Promise<void> {
    await this.#program.stop();
    this.#terminal.dispose();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }
}
