// What the runner, the suites and the places where programs run agree on.
import type { Typing } from './typist.ts';

/** An architecture that programs are made for, with Docker's names. */
export type Architecture = 'arm64' | 'amd64';

/** A program to run in a new container. */
export interface Command {
  /** The name of a root file system: `alpine` stands for `.cache/rootfs/alpine.tar`. See `images.ts`. */
  image: string;
  /** The first one is looked up in PATH if it has no slash. */
  args: string[];
  /**
   * Starts like `docker run IMAGE ARGS`: the image's entrypoint gets the arguments, and without
   * any, the image's own command runs. Otherwise only `args` count.
   */
  entrypoint?: boolean;
  /** Files of this PC that are added to the container before it starts. */
  files?: { from: string; path: string }[];
  /** Folders of this PC that a container in real Docker sees. Our machine does not have this. */
  folders?: { from: string; path: string; writable?: boolean }[];
  /** Added to the environment that the image sets. */
  env?: string[];
  user?: string;
  workingDir?: string;
  /** Standard input. Without it, the program reads the end of the file at once. */
  input?: string;
  /** Gives the program a terminal of 80 by 24 characters. Its output is all in `stdout` then. */
  terminal?: boolean;
  /** Instead of `input`, for a terminal: what somebody types, and when. `typist.ts` does it. */
  typing?: Typing[];
  /** Whether the program needs the internet. Nothing in the normal lists should. */
  internet?: boolean;
}

export interface Outcome {
  /** What the program returned, or 128 plus the signal that ended it. Null if it did not end by itself. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** From the start of the container to the end of the program. */
  ms: number;
  /** The CPU time for that, if somebody measured it. Unlike `ms`, it hardly depends on what else the PC does. */
  cpuMs?: number;
  timedOut: boolean;
  /** Also set if it was stopped earlier, because nothing happened any more. */
  hangs?: boolean;
  /** Set if not the program failed, but what it runs on: the machine itself crashed, or could not start it. */
  broken?: string;
  /** What our machine tells developers. Only worth showing if something went wrong. */
  log?: string;
}

/** A place where programs run: real Docker, or our machine. */
export interface Target {
  readonly name: string;
  /** Always returns, at the latest a few seconds after the limit. */
  run(command: Command, limitSeconds: number): Promise<Outcome>;
  close(): Promise<void>;
}

export type Verdict =
  /** The same as real Docker. */
  | 'pass'
  /** It ran to its end, but something is different. */
  | 'differs'
  /** The program ended too early, usually by a signal. */
  | 'crash'
  /** It did not end in time. */
  | 'timeout'
  /** The machine itself failed. */
  | 'broken'
  /** Skipped, with the reason in `details`. */
  | 'skipped';

export interface Result {
  id: string;
  verdict: Verdict;
  /** How long it took here, and on real Docker. */
  ms?: number;
  expectedMs?: number;
  /** The CPU time of our machine. */
  cpuMs?: number;
  /** What is different, as text for people. */
  details?: string;
  /** For a case that consists of several tests. The names are without the `id`. */
  parts?: { name: string; verdict: Verdict; details?: string }[];
}

/** One line in the report. */
export interface Case {
  /** Suite first: `guest/arm64-static/signals`, `images/python/json`. */
  id: string;
  /** `part` is the name of a single test in it. */
  run(target: Target, part?: string): Promise<Result>;
  /** Runs it on real Docker, and stores the result as what we expect. Returns what is wrong with it, or null. */
  record?(docker: Target): Promise<string | null>;
  /** What it runs, if that is a single command. */
  command?(part?: string): Command;
  /** How to run it by hand, for a shell. */
  show?(): Promise<string>;
  /** One of the few that need the least, for `--quick`. */
  quick?: boolean;
  /** Another name to choose it by, together with others: `ltp/Sockets`. */
  group?: string;
  /** Set if its time says how fast our machine is: at starting a container, or at its work. For `--speed`. */
  measures?: { kind: 'start' | 'work'; what: string };
}

export interface Suite {
  name: string;
  /**
   * All cases, in the order in which they should run. Cheap: starts nothing. With `all`, also
   * those that say nothing about our machine, because they do not work in real Docker.
   */
  cases(all?: boolean): Case[];
  /** Makes what these cases need, before the first one runs. */
  prepare?(ids: string[]): Promise<void>;
  /** The line of the first table in STATUS.md that a case belongs to. Without it, all are in one. */
  groupOf?(id: string): string;
  /** The suite's own section in STATUS.md, for the newest results on our machine. */
  report?(results: Result[]): string;
}
