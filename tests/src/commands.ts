// How the lists in `tests/images` describe commands. See the README for an introduction.
import type { Typing } from './typist.ts';

export interface Entry {
  /**
   * A command for the shell, or a list: a program with its arguments, which runs without a shell.
   *
   * Files and folders next to the list can be named like in `python3 json.py`. They are in the
   * current folder then, which is /tmp.
   */
  run: string | string[];
  /** Files and folders that the command needs, but does not name. */
  files?: string[];
  /** `bash`, for scripts that need it. */
  shell?: string;
  /** Standard input: a text, or the name of a file next to the list. */
  input?: string;
  env?: string[];
  /** A name or a number. Otherwise the image decides. */
  user?: string;
  /** Lets the image's entrypoint start it, as `docker run` does. */
  entrypoint?: boolean;
  /** Runs it in a terminal of 80 by 24 characters. */
  terminal?: boolean;
  /** Runs it in a terminal, and types this. */
  typing?: Typing[];
  /** In seconds. Without it, the limit depends on the time on real Docker. */
  limit?: number;
  /** Makes output the same that changes from run to run, such as times and process numbers. */
  replace?: [RegExp, string][];
  /** Says what it measures. Its time is that of the command alone, and appears in the report. */
  benchmark?: string;
}

/** Cases that are the same for some images. */
export interface Group {
  images: string[];
  cases: Record<string, Entry>;
}

type Short = Entry | string | string[];

/** The first image is the one that matters most. `defaults` are for all cases that do not say otherwise. */
export function commands(images: string | string[], cases: Record<string, Short>, defaults: Partial<Entry> = {}): Group {
  const complete = (entry: Short): Entry =>
    typeof entry === 'string' || Array.isArray(entry) ? { ...defaults, run: entry } : { ...defaults, ...entry };
  return {
    images: [images].flat(),
    cases: Object.fromEntries(Object.entries(cases).map(([name, entry]) => [name, complete(entry)])),
  };
}

/** For scripts in template strings: backslashes stay as they are, except in front of `${`. */
export const sh = (text: TemplateStringsArray): string => text.raw.join('').replaceAll('\\${', '${').replaceAll('\\`', '`');
