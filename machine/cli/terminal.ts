// The terminal that the CLI runs in, and the connection from it to a program.
import { spawnSync } from 'node:child_process';
import type { ProcessHandle, TerminalSize } from '../src/types.ts';

const { stdin, stdout, stderr } = process;

/** Ctrl-] three times, one directly after the other, ends everything. */
const ESCAPE = 0x1d;
const ESCAPE_COUNT = 3;

export function terminalSize(): TerminalSize {
  const { COLUMNS, LINES } = process.env;
  return { width: stdout.columns || Number(COLUMNS) || 80, height: stdout.rows || Number(LINES) || 24 };
}

/** Passes input, output, signals and the size of the terminal on, until the program has ended. */
export async function connect(
  program: ProcessHandle,
  { terminal, input }: { terminal: boolean; input: boolean },
  escape: () => void,
): Promise<void> {
  const cleanUp: (() => void)[] = [];
  const isRaw = terminal && input && stdin.isTTY;
  if (isRaw) {
    stdin.setRawMode(true);
    // Node lets the terminal still turn each new line into two characters. Programs that
    // draw move down with one, and would end up in the first column. `setRawMode(false)`
    // brings back everything as it was.
    spawnSync('stty', ['-opost'], { stdio: ['inherit', 'ignore', 'ignore'] });
    cleanUp.push(() => stdin.setRawMode(false));
  }
  if (terminal) {
    const resize = () => void program.resize(terminalSize());
    stdout.on('resize', resize);
    cleanUp.push(() => stdout.off('resize', resize));
  }
  if (input) cleanUp.push(passInput(program, isRaw ? escape : undefined));
  // As in Docker, the program gets the signals. Without a terminal, Ctrl-C is one.
  for (const [name, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1], ['SIGQUIT', 3]] as const) {
    const pass = () => void program.signal(number);
    process.on(name, pass);
    cleanUp.push(() => process.off(name, pass));
  }
  try {
    for (let output; (output = await program.output()); ) {
      const stream = output.stream === 'stdout' ? stdout : stderr;
      // The next piece is only asked for after this one, so a program cannot write
      // faster than somebody reads.
      if (!stream.write(output.data)) await new Promise((resolve) => stream.once('drain', resolve));
    }
  } finally {
    for (const undo of cleanUp) undo();
  }
}

function passInput(program: ProcessHandle, escape?: () => void): () => void {
  let escapes = 0;
  const onData = (data: Uint8Array) => {
    if (escape) {
      for (const byte of data) escapes = byte === ESCAPE ? escapes + 1 : 0;
      if (escapes >= ESCAPE_COUNT) return escape();
    }
    stdin.pause();
    // The bytes are in a buffer that Node uses for other things too.
    void program.input(Uint8Array.from(data)).then(() => stdin.resume(), () => {});
  };
  const onEnd = () => void program.endInput().catch(() => {});
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  return () => {
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.pause();
  };
}
