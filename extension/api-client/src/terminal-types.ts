import type { ExecOptions } from './types.ts';

/** A program in a container with a terminal that stays when nobody looks at it. */
export interface Terminal {
  /** Also works for `DockerClient.exec`: `resize` and `inspect`. */
  id: string;
  /** The ID of the container. */
  container: string;
  command: string[];
  labels: Record<string, string>;
  /** `created` until the first client attaches. An ended one is there for five minutes, with its last screen. */
  state: 'created' | 'running' | 'ended';
  /** As in `docker top`. 0 before it has started. */
  pid: number;
  /** Null before it has ended. */
  exitCode: number | null;
  rows: number;
  columns: number;
  /** How many are attached. */
  clients: number;
  /** What the program has written into the title of its window. */
  title: string;
  /** What the program says about its work. It can have several parts, and the newest is the last. */
  status: ProgramStatus[];
  created: number;
}

/** From the Program Status Protocol, OSC 7501, which Claude Code, Codex and others speak. */
export interface ProgramStatus {
  /** Empty for the program as a whole. `a/b` is a part of `a`. */
  id: string;
  /** `blocked` waits for the person. */
  state: 'idle' | 'working' | 'blocked' | 'done' | 'error';
  /** Only for `blocked`. With `auth`, somebody has to sign in. */
  kind: 'permission' | 'question' | 'auth' | null;
  /** From 0 to 100. */
  progress: number | null;
  /** The name of the program: `claude-code`. */
  app: string | null;
  title: string | null;
  message: string | null;
  /** When this began, in milliseconds since 1970. For `blocked`, when it asked this. An idle one that was done keeps that time. */
  since: number;
  /** When it began with its work, or with the last one if it is done. Null if it has not worked yet. */
  began: number | null;
}

export interface NewTerminal {
  /** Its ID or its name. */
  container: string;
  exec: Omit<ExecOptions, 'Tty' | 'AttachStdin' | 'AttachStdout' | 'AttachStderr'> & { /** Height and width. */ ConsoleSize?: [number, number] };
  /** What the client wants to know about it later, such as a name. */
  labels?: Record<string, string>;
  /** How much is kept of the lines that have left the screen, in bytes. One million without it. */
  history?: number;
}

/** A connection with a terminal. */
export interface TerminalSession {
  /** First a picture of what is there, for a terminal of this size, and then everything that the program writes. It ends with the program. */
  output: ReadableStream<Uint8Array>;
  /** Closing it ends the connection. The program goes on. */
  input: WritableStream<Uint8Array>;
}
