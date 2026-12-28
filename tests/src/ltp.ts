// The suite `ltp`: the Linux Test Project's tests for system calls, and the POSIX conformance
// tests that come with it. Real Docker says which of them have to pass. See ltp/README.md.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Behavior, type Expected, readExpected, storeExpected } from '../ltp/expected.ts';
import { callOf, groupOf, groups } from '../ltp/groups.ts';
import { addImage, build, getImage, hash } from './images.ts';
import { testsFolder } from './paths.ts';
import { withLog } from './results.ts';
import type { Case, Command, Outcome, Result, Suite, Target, Verdict } from './types.ts';

const folder = join(testsFolder, 'ltp');

addImage('ltp-arm64', () => {
  const files = ['Dockerfile', 'run.c', 'collect.sh', 'kernel-config'];
  const version = hash(...files.map((file) => readFileSync(join(folder, file), 'utf8')));
  const reference = `cauldron-tests/ltp-arm64:${version}`;
  return { platform: 'arm64', reference, file: `ltp-arm64-${version}`, make: () => build(reference, 'arm64', [folder]) };
});

/** How long a test may run when its behavior in real Docker is recorded. */
export const recordSeconds = 60;

/** Our machine may be much slower than the PC, but tests that hang should not hold up all others. */
const limitFor = (test: Expected): number => Math.min(300, 30 + (test.ms / 1000) * 20);

export function commandOf({ name, command }: Expected, timeFactor: number): Command {
  const program = name.startsWith('posix/') ? `/opt/ltp/${name}` : name.split('/').at(-1)!;
  // Some lines need a shell, for variables or for a second command.
  const args = !command ? [program] : /[$;`]/.test(command) ? ['sh', '-c', command] : command.split(' ');
  return { image: 'ltp-arm64', args: ['/opt/ltp/run', ...args], env: [`LTP_TIMEOUT_MUL=${timeFactor}`] };
}

export interface Seen {
  behavior: Behavior;
  passed: number;
  /** The most important line of the output. */
  reason?: string;
}

/** Results of LTP's programs are bits: 1 for a failed check, 2 for broken, 4 for a warning, 32 for skipped. */
export function judge(test: Expected, { code, stdout, stderr, timedOut, broken }: Outcome): Seen {
  const output = stdout + stderr;
  if (broken) return { behavior: 'broken', passed: 0, reason: broken };
  const posix = test.name.startsWith('posix/');
  const counts = posix ? undefined : countChecks(output);
  // Some of the oldest tests only say when something is wrong.
  const passed = counts?.TPASS || (code === 0 && !counts?.TCONF ? 1 : 0);
  const seen = (behavior: Behavior, ...types: string[]): Seen => ({ behavior, passed, reason: reason(output, code, types) });
  if (timedOut) return seen('timeout', 'TFAIL', 'TBROK');
  if (code === 0 && passed) return { behavior: 'pass', passed };
  if (posix) return seen(code === 1 ? 'fail' : code === 4 || code === 5 ? 'skipped' : 'broken');
  if (counts?.TFAIL || code === 1) return seen('fail', 'TFAIL', 'TBROK');
  if (counts?.TBROK || code === null || code & ~32) return seen('broken', 'TBROK', 'TWARN', 'TFAIL');
  if (passed) return { behavior: 'pass', passed };
  return seen('skipped', 'TCONF');
}

/** How many checks of each kind a program reported. Undefined if it does not use one of LTP's libraries. */
function countChecks(output: string): Record<string, number> | undefined {
  const summary = [...output.matchAll(/^passed +(\d+)\nfailed +(\d+)\nbroken +(\d+)\nskipped +(\d+)\nwarnings +(\d+)$/gm)].at(-1);
  if (summary) {
    const [TPASS, TFAIL, TBROK, TCONF, TWARN] = summary.slice(1).map(Number);
    return { TPASS, TFAIL, TBROK, TCONF, TWARN };
  }
  const counts: Record<string, number> = {};
  for (const [, type] of output.matchAll(/^\S+ +\d+ +(T[A-Z]{4}) +:/gm)) counts[type] = (counts[type] ?? 0) + 1;
  return Object.keys(counts).length ? { TPASS: 0, ...counts } : undefined;
}

/** `open01.c:40: TFAIL: text` from the new library, `open01  1  TFAIL  :  open01.c:40: text` from the old one. */
const isResult = (line: string, types: string[]): boolean => types.some((type) => line.includes(type));

function reason(output: string, code: number | null, types: string[]): string {
  const lines = output.trim().split('\n');
  for (const type of types) {
    const found = lines.find((line) => isResult(line, [type]));
    if (found) return clean(found);
  }
  const last = clean(lines.at(-1) ?? '');
  return code !== null && code > 128 ? `ended by signal ${code - 128}: ${last}` : last;
}

const clean = (line: string): string =>
  line.replace(/^\S+ +\d+ +(T[A-Z]{4}) +: +/, '$1: ').replace(/^\S+:\d+: (?=T[A-Z]{4})/, '')
    .replace(/[^\x20-\x7e]/g, '?').replace(/\s+/g, ' ').trim().slice(0, 160);

/** Addresses and process numbers are never the same. */
const withoutNumbers = (text = ''): string => text.replace(/0x[0-9a-f]+|\d+/g, 'N');

async function check(target: Target, id: string, test: Expected): Promise<Result> {
  if (['new', 'omitted', 'unknown'].includes(test.behavior)) {
    const why = test.reason ?? 'Nothing is recorded yet. Use tests/ltp/record.ts.';
    return { id, verdict: 'skipped', details: `We do not know what is right. ${why}` };
  }
  const real = target.name === 'docker';
  const outcome = await target.run(commandOf(test, real ? 1 : 10), real ? recordSeconds : limitFor(test));
  const seen = judge(test, outcome);
  const common = { id, ms: outcome.ms, expectedMs: test.ms };
  // What a container is not allowed to do has to fail with the same error, because programs look at it.
  const isRight = test.behavior === 'pass'
    ? seen.behavior === 'pass' && seen.passed >= test.passed
    : seen.behavior === test.behavior && withoutNumbers(seen.reason) === withoutNumbers(test.reason);
  if (isRight) return { ...common, verdict: 'pass' };
  const verdicts: Partial<Record<Behavior, Verdict>> = { timeout: 'timeout', broken: 'crash' };
  const verdict = outcome.broken ? 'broken' : (verdicts[seen.behavior] ?? 'differs');
  return { ...common, verdict, details: withLog(explain(test, seen, outcome), outcome) };
}

/** What a person needs to see first: the checks that went wrong, and the end of the output. */
function explain(test: Expected, seen: Seen, { code, stdout, stderr, timedOut, broken }: Outcome): string {
  if (broken) return broken;
  const lines = (stdout + stderr).trimEnd().split('\n');
  const important = lines.filter((line) => isResult(line, ['TFAIL', 'TBROK', 'TCONF', 'TWARN']));
  const summary = lines.findLastIndex((line) => line === 'Summary:');
  const end = lines.slice(0, summary > 0 ? summary : undefined).filter((line) => line.trim()).slice(-6);
  const how = timedOut ? 'It did not end in time' : `It ended with ${code}`;
  return [
    `${how}, and ${seen.passed} of ${test.passed} checks passed.`,
    ...(test.behavior === 'pass' ? [] : [`In real Docker, this is "${test.behavior}": ${test.reason}`]),
    ...important.slice(0, 12),
    ...(important.length > 12 ? [`... and ${important.length - 12} more of these`] : []),
    ...(end.every((line) => important.includes(line)) ? [] : ['The end of its output:', ...end.map((line) => `  ${line}`)]),
  ].map((line) => (line.length > 300 ? `${line.slice(0, 300)}...` : line)).join('\n');
}

/**
 * Failures that say something about the PC that recorded them, and not about Linux: it was
 * busy, or its kernel had crashed before.
 */
const notLinux = /slept for too long|Worker timeout is too short|Difference between successive readings|Kernel is already tainted/;

/** What several runs of a test on real Docker say about it. */
export function summarize(test: Expected, seen: Seen[], ms: number): Expected {
  const behaviors = seen.map(({ behavior }) => behavior);
  const isSame = new Set(behaviors).size === 1;
  const why = seen.find(({ reason }) => reason)?.reason;
  const isKnown = isSame && behaviors[0] !== 'timeout' && !(why && notLinux.test(why));
  const counts = seen.map(({ passed }) => passed);
  return {
    name: test.name,
    command: test.command,
    behavior: isKnown ? behaviors[0] : 'unknown',
    // Some tests check as often as they can in a certain time, and our machine is slower.
    passed: new Set(counts).size === 1 ? counts[0] : Math.min(1, ...counts),
    ms,
    reason: isSame ? (behaviors[0] === 'timeout' ? `No end after ${recordSeconds} seconds` : why) : `${behaviors.join(' ')}: ${why}`,
  };
}

/** Stores what a test does in real Docker, after up to three runs in containers of its own. */
export async function recordAlone(docker: Target, test: Expected): Promise<string | null> {
  const seen: Seen[] = [];
  let ms = Infinity;
  // Once is enough for a test that says that it cannot run here, and for one that hangs.
  while (seen.length < 3 && !['skipped', 'timeout'].includes(seen[0]?.behavior)) {
    const outcome = await docker.run(commandOf(test, 1), recordSeconds);
    if (outcome.broken) return outcome.broken;
    seen.push(judge(test, outcome));
    ms = Math.min(ms, outcome.ms);
  }
  storeExpected(summarize(test, seen, ms));
  return null;
}

/** The tests for a first look, one name in each line. They run in this order, before all others. */
const quickNames = readFileSync(join(folder, 'quick.txt'), 'utf8').split('\n').filter((line) => line && !line.startsWith('#'));
const quick = new Map(quickNames.map((name, position) => [name, position]));
const position = ({ name }: Expected): number => quick.get(name) ?? quick.size;

/** For people, a number that is 0 only makes a table harder to read. */
const cell = (count: number): string => (count ? String(count) : '');

interface Row {
  docker: Record<'pass' | 'fail' | 'broken' | 'other', number>;
  ours: Record<'pass' | 'fail' | 'broken' | 'missing', number>;
}

const newRow = (): Row => ({
  docker: { pass: 0, fail: 0, broken: 0, other: 0 },
  ours: { pass: 0, fail: 0, broken: 0, missing: 0 },
});

/**
 * A table by call: what the tests do in real Docker, and what those that pass there do on
 * our machine. `results` are from a run with this suite, other results in it do not matter.
 */
export function report(results: Result[]): string {
  const byId = new Map(results.map((result) => [result.id, result]));
  const calls = new Map<string, Row>();
  const sums = new Map(groups.map((group) => [group, newRow()]));
  const total = newRow();
  for (const { name, behavior } of readExpected().values()) {
    const call = callOf(name);
    if (!calls.has(call)) calls.set(call, newRow());
    for (const row of [calls.get(call)!, sums.get(groupOf(call))!, total]) {
      row.docker[behavior === 'pass' || behavior === 'fail' || behavior === 'broken' ? behavior : 'other']++;
      if (behavior !== 'pass') continue;
      const verdict = byId.get(`ltp/${name}`)?.verdict ?? 'skipped';
      row.ours[verdict === 'pass' ? 'pass' : verdict === 'differs' ? 'fail' : verdict === 'skipped' ? 'missing' : 'broken']++;
    }
  }
  const format = (name: string, { docker, ours }: Row): string =>
    `| ${[name, docker.pass, docker.fail, docker.broken, docker.other, ours.pass, ours.fail, ours.broken, ours.missing]
      .map((value) => (typeof value === 'number' ? cell(value) : value)).join(' | ')} |`;
  const head = (name: string): string[] => [
    `| ${name} | Docker: pass | fail | broken | other | Ours: pass | fail | broken | not run |`,
    '|---|---|---|---|---|---|---|---|---|',
  ];
  const lines = [
    '## Linux Test Project',
    '',
    'The tests of LTP by the call that they are about. Our machine only runs those that pass in real Docker. In Docker, "other" are tests that cannot run in a container, that we leave out, or where we do not know what is right. "Broken" are tests that could not go on, hung, or crashed.',
    '',
    ...head('Group'),
    ...groups.map((group) => format(group, sums.get(group)!)),
    format('**All**', total),
  ];
  const sorted = [...calls].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const group of groups) {
    const own = sorted.filter(([call, { docker }]) => groupOf(call) === group && docker.pass);
    if (own.length) lines.push('', `### ${group}`, '', ...head('Call'), ...own.map(([call, row]) => format(call, row)));
  }
  const useless = sorted.filter(([, { docker }]) => !docker.pass).map(([call]) => call);
  lines.push('', `No test passes in a container for: ${useless.join(', ')}.`);
  return lines.join('\n');
}

async function show(test: Expected): Promise<string> {
  const { image, args } = commandOf(test, 1);
  const words = args.map((word) => (/^[\w./=+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`));
  return `docker run --rm --network none ${(await getImage(image)).reference} ${words.join(' ')}`;
}

export const ltp: Suite = {
  name: 'ltp',
  cases: (all) => {
    const tests = [...readExpected().values()].filter(({ behavior }) => all || behavior === 'pass');
    return tests.sort((a, b) => position(a) - position(b)).map((test): Case => ({
      id: `ltp/${test.name}`,
      group: `ltp/${groupOf(callOf(test.name))}`,
      quick: quick.has(test.name),
      run(target) {
        return check(target, this.id, test);
      },
      record: (docker) => recordAlone(docker, test),
      command: () => commandOf(test, 10),
      show: () => show(test),
    }));
  },
  groupOf: (id) => (id.startsWith('ltp/posix/') ? 'Linux Test Project, POSIX tests' : 'Linux Test Project'),
  report,
};
