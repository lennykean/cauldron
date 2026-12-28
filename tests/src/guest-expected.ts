// The files in `guest/expected`: what each guest program has to print, for each test in it.
//
// PROGRAM.txt is what the first variant prints, normally arm64-static. If another variant prints
// something else, PROGRAM.VARIANT.txt has only the tests that are different, so that everybody
// can see what they are. arm64 decides what is right: its programs run on a real CPU.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { folder } from './guest-programs.ts';

/** What the tests of a program print, by their names, in the order in which they run. */
export type Tests = Map<string, string>;

const expectedFolder = join(folder, 'expected');
const introduction = (program: string): string => `# Only what is not as in ${program}.txt.\n`;
const absent = '# This variant does not have this test.\n';

/** Splits what a program printed into its tests. What comes before the first one has the name ''. */
export function split(output: string): Tests {
  const tests: Tests = new Map();
  let name = '';
  for (const line of output.replace(/\n$/, '').split('\n')) {
    const header = /^\[(\w+)\]$/.exec(line);
    if (header) {
      name = header[1];
      tests.set(name, '');
    } else {
      tests.set(name, `${tests.get(name) ?? ''}${line}\n`);
    }
  }
  return tests;
}

const format = (tests: Tests): string => [...tests].map(([name, text]) => `[${name}]\n${text}`).join('');

function read(name: string): string | null {
  const path = join(expectedFolder, `${name}.txt`);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** What a variant of a program has to print, or null if nothing is recorded. */
export function readExpected(program: string, variant: string): Tests | null {
  const main = read(program);
  const own = read(`${program}.${variant}`);
  if (own === null) return main === null ? null : split(main);
  // Older files have all tests.
  if (!own.startsWith('#')) return split(own);
  const tests = split(main ?? '');
  for (const [name, text] of split(own.slice(own.indexOf('\n') + 1))) {
    if (text === absent) tests.delete(name);
    else tests.set(name, text);
  }
  return tests;
}

/** Stores what the first variant prints, or what another one prints that is different. */
export function writeExpected(program: string, variant: string, tests: Tests, isFirst: boolean): void {
  mkdirSync(expectedFolder, { recursive: true });
  if (isFirst) return writeFileSync(join(expectedFolder, `${program}.txt`), format(tests));
  const main = split(read(program) ?? '');
  const different: Tests = new Map([...tests].filter(([name, text]) => main.get(name) !== text));
  for (const name of main.keys()) if (!tests.has(name)) different.set(name, absent);
  const path = join(expectedFolder, `${program}.${variant}.txt`);
  if (different.size === 0) rmSync(path, { force: true });
  else writeFileSync(path, introduction(program) + format(different));
}
