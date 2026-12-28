// Reads and writes expected.txt: every test, with what it does in real Docker.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Behavior =
  /** At least one check passes, and nothing else goes wrong. */
  | 'pass'
  /** A check fails. */
  | 'fail'
  /** The test cannot do what it has to do before or between its checks. */
  | 'broken'
  /** It says itself that it cannot run here, for example because it needs more rights. */
  | 'skipped'
  /** Only for a single run: it does not end in time. */
  | 'timeout'
  /** We could not find out what is right. The reason says why. */
  | 'unknown'
  /** We do not run it, because it only makes load. */
  | 'omitted'
  /** Nobody has recorded it yet. */
  | 'new';

export interface Expected {
  /** `fork/fork01`, or `posix/pthread_create/1-1`. */
  name: string;
  behavior: Behavior;
  /** How many checks pass. 1 if the number is not always the same. */
  passed: number;
  ms: number;
  /** What to run, if it is not simply the last part of the name. */
  command?: string;
  /** What it says when it does not pass. */
  reason?: string;
}

const file = join(import.meta.dirname, 'expected.txt');

const header = `# What each test does in real Docker, in a container without additional rights:
# name, behavior, number of checks that pass, milliseconds.
# After a $, the command, if it is not the test's name. After a #, why it does not pass.
# Written by \`node tests/ltp/record.ts\`. See README.md.
`;

const line = /^(\S+) +(\w+) +(\d+) +(\d+)(?: +\$ (.*?))?(?: +# (.*))?$/;

let table: Map<string, Expected> | undefined;

export function readExpected(): Map<string, Expected> {
  if (table) return table;
  table = new Map();
  for (const text of readFileSync(file, 'utf8').split('\n')) {
    if (!text || text.startsWith('#')) continue;
    const match = line.exec(text);
    if (!match) throw new Error(`Cannot read this line in ${file}: ${text}`);
    const [, name, behavior, passed, ms, command, reason] = match;
    table.set(name, { name, behavior: behavior as Behavior, passed: Number(passed), ms: Number(ms), command, reason });
  }
  return table;
}

export function writeExpected(tests: Iterable<Expected>): void {
  const lines = [...tests].map(({ name, behavior, passed, ms, command, reason }) => {
    const columns = `${name.padEnd(36)} ${behavior.padEnd(8)} ${String(passed).padStart(5)} ${String(ms).padStart(6)}`;
    return columns + (command ? `  $ ${command}` : '') + (reason ? `  # ${reason}` : '');
  });
  const temporary = `${file}.${process.pid}`;
  writeFileSync(temporary, `${header}\n${lines.join('\n')}\n`);
  renameSync(temporary, file);
}

/** Changes one line of the file. */
export function storeExpected(test: Expected): void {
  const all = readExpected();
  all.set(test.name, test);
  writeExpected(all.values());
}
