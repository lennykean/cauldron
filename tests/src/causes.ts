// Sorts the failures of a run by what they have in common. One missing call can break hundreds of
// tests, so the first line of the list is what is worth fixing first.
import { basename } from 'node:path';
import { count, flatten, type Run } from './results.ts';

/** Only on our side of a difference, or said by the machine itself. */
const isOurs = (line: string): boolean => /^\s*\+ \s*\S/.test(line) || line.includes('[machine]');

/** The text without what is different in every test: numbers, names in quotes, and columns. */
const shorten = (line: string): string =>
  line.replace(/^\s*\+ /, '').replace(/0x[0-9a-f]+|\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 140);

/** The words of errors say more than the output that is different because of them. */
const isError = (text: string): boolean =>
  /\[machine\]|not implemented|panicked|RuntimeError|SIGILL|SIGSEGV|SIGBUS|SIGABRT|\bE[A-Z]{3,}\b|denied|No such|not permitted|not supported|Invalid|failed|can't|cannot|[Ee]rror/.test(text);

interface Failure {
  name: string;
  signs: Set<string>;
}

function failuresOf(run: Run): Failure[] {
  const failures: Failure[] = [];
  for (const [name, { verdict, details = '' }] of flatten(run.results)) {
    if (verdict === 'pass' || verdict === 'skipped') continue;
    const lines = details.split('\n');
    const own = lines.filter(isOurs).map(shorten).filter((line) => line.length > 3);
    const errors = own.filter(isError);
    // Without an error, all that is known is how it ended: it crashed, was too slow, or differs.
    const signs = errors.length ? errors : [verdict === 'differs' ? 'another output, without an error' : `${verdict}: ${shorten(lines[0])}`];
    failures.push({ name, signs: new Set(signs) });
  }
  return failures;
}

/** The causes, the one that explains most failures first. Each failure is counted once. */
export function causes(run: Run & { path: string }, full: boolean): string {
  let failures = failuresOf(run);
  const lines = [`${basename(run.path)} (${run.commit}, ${run.target}): ${count(run.results)}`];
  const all = failures.length;
  while (failures.length) {
    const counts = new Map<string, number>();
    for (const { signs } of failures) for (const sign of signs) counts.set(sign, (counts.get(sign) ?? 0) + 1);
    const [sign, number] = [...counts].reduce((best, next) => (next[1] > best[1] ? next : best));
    const own = failures.filter(({ signs }) => signs.has(sign)).map(({ name }) => name);
    failures = failures.filter(({ signs }) => !signs.has(sign));
    const shown = full ? own : own.slice(0, 4);
    lines.push('', `${number} (${Math.round((number / all) * 100)}%)  ${sign}`, ...shown.map((name) => `      ${name}`));
    if (own.length > shown.length) lines.push(`      ... and ${own.length - shown.length} more. --full shows all.`);
  }
  return lines.join('\n');
}
