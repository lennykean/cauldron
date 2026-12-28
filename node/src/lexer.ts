// Finds words in JavaScript that are code, and not a part of a text, a comment or a regular expression.
//
// The hard part of that is what a slash means: a division after a value, the start of a regular expression
// anywhere else. The word or sign before it decides, as in es-module-lexer.

/** Words after which a value begins. */
const BEFORE_VALUE = new Set([
  'await', 'case', 'default', 'delete', 'do', 'else', 'extends', 'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof',
  'void', 'yield',
]);
/** Words whose parentheses belong to a statement, so that another one begins after them. */
const WITH_CONDITION = new Set(['if', 'while', 'for', 'with']);

const isSpace = (code: number): boolean =>
  code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;

export const isWordCode = (code: number): boolean =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 36 || code === 95
  || code > 127;

/** The last place before `at` that is neither space nor a comment on one line. */
function skipBack(code: string, at: number): number {
  let index = at - 1;
  for (;;) {
    while (index >= 0 && isSpace(code.charCodeAt(index))) index--;
    if (code[index] !== '/' || code[index - 1] !== '*') return index;
    index = code.lastIndexOf('/*', index - 2) - 1;
  }
}

/** The word that ends at `end`. */
function wordBefore(code: string, end: number): string {
  let start = end;
  while (start >= 0 && isWordCode(code.charCodeAt(start))) start--;
  return code.slice(start + 1, end + 1);
}

/** Where the parentheses that end here have begun. This does not look at texts, which are rare in such places. */
function openingOf(code: string, end: number): number {
  let depth = 0;
  for (let index = end; index >= 0; index--) {
    const letter = code[index];
    if (letter === ')') depth++;
    else if (letter === '(' && --depth === 0) return index;
  }
  return -1;
}

/** Does a regular expression begin with the slash at `at`? */
function isRegExp(code: string, at: number): boolean {
  const end = skipBack(code, at);
  if (end < 0) return true;
  const letter = code[end]!;
  if (isWordCode(code.charCodeAt(end))) {
    const word = wordBefore(code, end);
    return BEFORE_VALUE.has(word) && code[end - word.length] !== '.';
  }
  if (letter === ')') {
    const word = wordBefore(code, skipBack(code, openingOf(code, end)));
    return WITH_CONDITION.has(word);
  }
  if (letter === ']' || letter === '"' || letter === "'" || letter === '`') return false;
  // `i++ / 2`, but also `a + /x/`.
  if ((letter === '+' || letter === '-') && code[end - 1] === letter) return false;
  return true; // Also after a brace, which almost always ends a block.
}

/** Where the text that begins at `at` ends. */
function endOfText(code: string, at: number): number {
  const quote = code[at]!;
  for (let index = at; ;) {
    index = code.indexOf(quote, index + 1);
    if (index < 0) return code.length;
    let slashes = 0;
    while (code.charCodeAt(index - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) return index + 1;
  }
}

function endOfRegExp(code: string, at: number): number {
  let isClass = false;
  for (let index = at + 1; index < code.length; index++) {
    const letter = code.charCodeAt(index);
    if (letter === 92) index++;
    else if (letter === 91) isClass = true;
    else if (letter === 93) isClass = false;
    else if (letter === 47 && !isClass) return index + 1;
    else if (letter === 10) return at + 1; // It was a division after all.
  }
  return code.length;
}

/**
 * Calls `found` with the place of each `word` that is code. Words that follow a dot do not count, because they are
 * names of properties.
 */
export function findWords(code: string, word: string, found: (at: number) => void): void {
  const interesting = new RegExp(`["'\`/{}]|${word}`, 'g');
  /** For each open template, how many braces are open in the code inside of it. */
  const templates: number[] = [];
  let braces = 0;
  /** Goes on in a template. Returns where code begins again. */
  const template = (from: number): number => {
    for (let index = from; index < code.length; index++) {
      const letter = code.charCodeAt(index);
      if (letter === 92) index++;
      else if (letter === 96) return index + 1;
      else if (letter === 36 && code.charCodeAt(index + 1) === 123) {
        templates.push(braces);
        braces = 0;
        return index + 2;
      }
    }
    return code.length;
  };
  for (let match = interesting.exec(code); match; match = interesting.exec(code)) {
    const at = match.index;
    switch (match[0]) {
      case '"':
      case "'":
        interesting.lastIndex = endOfText(code, at);
        break;
      case '`':
        interesting.lastIndex = template(at + 1);
        break;
      case '{':
        braces++;
        break;
      case '}':
        if (templates.length && !braces) {
          braces = templates.pop()!;
          interesting.lastIndex = template(at + 1);
        } else {
          braces--;
        }
        break;
      case '/': {
        const next = code[at + 1];
        if (next === '/') {
          const end = code.indexOf('\n', at);
          interesting.lastIndex = end < 0 ? code.length : end;
        } else if (next === '*') {
          const end = code.indexOf('*/', at + 2);
          interesting.lastIndex = end < 0 ? code.length : end + 2;
        } else if (isRegExp(code, at)) {
          interesting.lastIndex = endOfRegExp(code, at);
        }
        break;
      }
      default: {
        const end = at + word.length;
        if (at && isWordCode(code.charCodeAt(at - 1))) break;
        if (isWordCode(code.charCodeAt(end))) break;
        const before = skipBack(code, at);
        if (code[before] === '.' && code[before - 1] !== '.') break;
        found(at);
      }
    }
  }
}
