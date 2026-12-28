// Which files do not belong to a project: https://git-scm.com/docs/gitignore. The details are those
// of Git itself, and ignore.test.ts compares them with it.

interface Pattern {
  expression: RegExp;
  /** False with `!`, which takes something back in. */
  ignores: boolean;
  onlyFolders: boolean;
  /** Without a slash in it, a pattern is about names in all folders below. */
  isPath: boolean;
}

/** What one `.gitignore` says about everything below its folder. */
export class IgnoreFile {
  /** The last one wins, so it comes first here. */
  readonly #patterns: Pattern[];

  constructor(text: string) {
    this.#patterns = text
      .replace(/^\uFEFF/, '')
      .split('\n')
      .flatMap((line) => read(line) ?? [])
      .reverse();
  }

  /** Undefined if it says nothing. `path` begins in the folder of the file. */
  ignores(path: string, isFolder: boolean): boolean | undefined {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return this.#patterns.find(({ expression, onlyFolders, isPath }) => (isFolder || !onlyFolders) && expression.test(isPath ? path : name))?.ignores;
  }
}

function read(line: string): Pattern | undefined {
  if (line.startsWith('#')) return undefined;
  // Spaces at the end only count after a backslash.
  let text = line.replace(/\r$/, '').replace(/^((?:\\.|[^\\])*?) +$/, '$1');
  const ignores = !text.startsWith('!');
  if (!ignores) text = text.slice(1);
  const onlyFolders = text.endsWith('/');
  if (onlyFolders) text = text.slice(0, -1);
  const isPath = text.includes('/');
  const expression = translate(text.replace(/^\//, ''));
  return expression && { expression, ignores, onlyFolders, isPath };
}

/** Undefined if it cannot match anything. */
function translate(pattern: string): RegExp | undefined {
  if (!pattern) return undefined;
  const firstSpecial = pattern.search(/[*?[\\]/);
  let expression = '';
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!;
    if (char === '*') {
      const from = at;
      while (pattern[at + 1] === '*') at++;
      const rest = pattern.slice(at + 1);
      // Two stars mean any number of folders if they stand alone between slashes. Git also believes that
      // after ordinary letters at the beginning, as in `src**/test`.
      const areFolders = at > from && (from === firstSpecial || pattern[from - 1] === '/') && /^(\\?\/|$)/.test(rest);
      if (areFolders && rest.startsWith('/')) {
        expression += '(?:.*/)?';
        at++;
      } else {
        expression += areFolders ? '.*' : '[^/]*';
      }
    } else if (char === '?') {
      expression += '[^/]';
    } else if (char === '[') {
      const set = readSet(pattern, at + 1);
      if (!set) return undefined;
      expression += set.expression;
      at = set.end;
    } else {
      const literal = char === '\\' ? pattern[++at] : char;
      if (literal === undefined) return undefined;
      expression += escape(literal);
    }
  }
  return new RegExp(`^${expression}$`, 's');
}

const SETS: Record<string, string> = {
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  blank: ' \\t',
  cntrl: '\\x00-\\x1f\\x7f',
  digit: '0-9',
  graph: '\\x21-\\x7e',
  lower: 'a-z',
  print: '\\x20-\\x7e',
  punct: '!-\\/:-@\\[-`{-~',
  space: ' \\t-\\r',
  upper: 'A-Z',
  xdigit: 'A-Fa-f0-9',
};

/** What is between `[` and `]`, and where it ends. */
function readSet(pattern: string, at: number): { expression: string; end: number } | undefined {
  const isNegated = pattern[at] === '!' || pattern[at] === '^';
  if (isNegated) at++;
  let content = '';
  /** Where a range can begin. */
  let before: string | undefined;
  // A bracket right at the beginning does not end the set.
  for (let isFirst = true; isFirst || pattern[at] !== ']'; at++, isFirst = false) {
    let char = pattern[at];
    if (char === undefined) return undefined;
    const isRange = char === '-' && before !== undefined && pattern[at + 1] !== undefined && pattern[at + 1] !== ']';
    if (isRange) char = pattern[++at]!;
    const named = !isRange && char === '[' && pattern[at + 1] === ':' ? /^\[:([^\]]*)\]/.exec(pattern.slice(at)) : undefined;
    if (named === null) return undefined;
    if (named?.[1]!.endsWith(':')) {
      const set = SETS[named[1]!.slice(0, -1)];
      if (!set) return undefined;
      content += set;
      at += named[0].length - 1;
      before = undefined;
      continue;
    }
    if (char === '\\') char = pattern[++at];
    if (char === undefined) return undefined;
    if (isRange) {
      // Nothing is between two characters in the wrong order.
      if (before! <= char) content += `-${escape(char)}`;
      before = undefined;
    } else {
      content += escape(char);
      before = char;
    }
  }
  return { expression: `(?!/)[${isNegated ? '^' : ''}${content}]`, end: at };
}

const escape = (char: string) => char.replace(/[\\^$.*+?()[\]{}|/-]/, '\\$&');
