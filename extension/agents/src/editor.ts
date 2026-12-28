// What an agent can see of the editor, and ask of it. container-tools/src/agents/editor.ts has all of this in VS Code. The
// protocols of the agents only know this file, so their tests need no editor.

/** From 0. The same as in VS Code and in the Language Server Protocol. */
export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

/** Where the person is. If nothing is selected, both ends are the cursor and `text` is empty. */
export interface Selection extends Range {
  /** Absolute, in the container. */
  path: string;
  text: string;
}

/** What is on the screen of the file in front, or of the one that was there before, as with `Selection`. */
export interface View {
  path: string;
  /** Of `lines`, from 0. */
  first: number;
  lines: string[];
  /** How many lines the file has. */
  count: number;
  isChanged: boolean;
}

export interface OpenFile {
  path: string;
  /** The one in front. */
  isActive: boolean;
  isChanged: boolean;
}

export type Severity = 'error' | 'warning' | 'info' | 'hint';

export interface Problem extends Range {
  path: string;
  message: string;
  severity: Severity;
  /** Who says so: `ts`. */
  source?: string;
  code?: string;
}

/** What an agent would like to write into a file. */
export interface Suggestion {
  path: string;
  text: string;
}

/** People can change the text before they accept it. */
export type Decision = { isAccepted: true; text: string } | { isAccepted: false };

export interface Editor {
  /** The folders of the project, absolute. */
  readonly folders: readonly string[];
  /** Of the file in front, or of the one that was there before something else came, such as a terminal. */
  selection(): Selection | undefined;
  view(): View | undefined;
  /** In the order in which somebody has used them, the newest first. */
  files(): OpenFile[];
  /** Calls it when `selection` or `files` say something else. Not for each key: a moment after the last one. Returns what ends this. */
  onChange(listener: () => void): () => void;
  /** The lines of a file, with changes that are not saved. */
  read(path: string): Promise<string[]>;
  /** Of all files, or of one. */
  problems(path?: string): Problem[];
  /**
   * Shows it, and waits until somebody decides. That can also happen in the terminal of the agent. So `signal`
   * takes it away again, and then this rejects with its reason.
   */
  suggest(suggestion: Suggestion, signal: AbortSignal): Promise<Decision>;
}
