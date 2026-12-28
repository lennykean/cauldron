// The files in `tests/images/expected`: what the commands do on real Docker. One file for each
// image, made to be read and to look good in a diff.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testsFolder } from './paths.ts';

export interface Expected {
  code: number;
  ms: number;
  stdout: string;
  stderr: string;
  /** A hash of the command that did this. It says whether the command has changed since. */
  command?: string;
}

const folder = join(testsFolder, 'images', 'expected');
const path = (image: string): string => join(folder, `${image}.txt`);
const noNewline = '\\ No newline at the end\n';

const introduction = `What the commands in tests/images print on real Docker, and how long they take there.
Made by "node tests/run.ts images/IMAGE/ --record". Characters that cannot be seen are like \\r, \\e and \\x07.
What is in brackets stands for the command: when the command changes, it has to be recorded again.

`;

// What would be invisible, or look like our own lines, becomes \xNN, \r or \e.
const hex = (char: string): string => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
const escape = (text: string): string =>
  text
    .replace(/\\(?=x[0-9a-f]{2}|[re])/g, hex)
    .replaceAll('\r', '\\r')
    .replaceAll('\x1b', '\\e')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, hex)
    .replace(/^(?:=(?=== )|-(?=-- stderr$)|\\(?= No newline at the end$))/gm, hex);
const unescape = (text: string): string =>
  text.replace(/\\(?:x([0-9a-f]{2})|[re])/g, (all, code?: string) =>
    code ? String.fromCharCode(parseInt(code, 16)) : all === '\\r' ? '\r' : '\x1b',
  );

function section(text: string): string {
  if (text === '') return '';
  return text.endsWith('\n') ? escape(text) : `${escape(text)}\n${noNewline}`;
}

function parse(text: string): string {
  return unescape(text.endsWith(`\n${noNewline}`) ? text.slice(0, -noNewline.length - 1) : text);
}

const files = new Map<string, Map<string, Expected>>();

/** What we expect from an image, by the names of the cases. */
export function readExpected(image: string): Map<string, Expected> {
  let known = files.get(image);
  if (known) return known;
  known = new Map();
  files.set(image, known);
  if (!existsSync(path(image))) return known;
  for (const block of readFileSync(path(image), 'utf8').split(/^=== /m).slice(1)) {
    const line = block.indexOf('\n');
    const header = /^(.+): (?:exit (\d+), )?(\d+) ms(?: \((\w+)\))?$/.exec(block.slice(0, line));
    if (!header) throw new Error(`${path(image)} has a line that nobody understands: ${block.slice(0, line)}`);
    // Every block ends with an empty line that is not part of the output.
    const [stdout, stderr = ''] = block.slice(line + 1, -1).split(/^--- stderr\n/m);
    known.set(header[1], {
      code: Number(header[2] ?? 0),
      ms: Number(header[3]),
      stdout: parse(stdout),
      stderr: parse(stderr),
      command: header[4],
    });
  }
  return known;
}

/** Stores what one case does. `order` has the names of all cases that exist. */
export function writeExpected(image: string, name: string, expected: Expected, order: string[]): void {
  files.delete(image); // Somebody else may have changed the file.
  const all = readExpected(image).set(name, expected);
  const blocks = order.filter((one) => all.has(one)).map((one) => {
    const { code, ms, stdout, stderr, command } = all.get(one)!;
    const errors = stderr ? `--- stderr\n${section(stderr)}` : '';
    return `=== ${one}: ${code ? `exit ${code}, ` : ''}${ms} ms${command ? ` (${command})` : ''}\n${section(stdout)}${errors}\n`;
  });
  mkdirSync(folder, { recursive: true });
  writeFileSync(path(image), introduction + blocks.join(''));
}
