// The suite `guest`: programs in C that print facts, one program for each topic. Real Linux
// says what they have to print, and `guest/expected` keeps it.
import { difference } from './difference.ts';
import { Docker } from './docker.ts';
import { readExpected, split, type Tests, writeExpected } from './guest-expected.ts';
import { allPrograms, baseImage, compiled, compile, programsFor, setting, type Variant, variants } from './guest-programs.ts';
import { withLog } from './results.ts';
import type { Case, Command, Outcome, Result, Suite, Target, Verdict } from './types.ts';

/**
 * Tests that the VM gets wrong for amd64, because there is no real CPU for such programs there,
 * but QEMU: `// wrong in qemu: process_1 no_zombies`. For them, amd64 has to print what arm64 does.
 */
const wrongInQemu = (program: string, variant: Variant): string[] =>
  (variant.platform === 'amd64' && setting(program, 'wrong in qemu')?.split(' ')) || [];

/** The variant whose output is the main file. */
const firstOf = (program: string): Variant => variants.find((variant) => programsFor(variant).includes(program))!;

interface Part {
  verdict: Verdict;
  output: string;
  details?: string;
}

/** The program is a file that gets added to the image. */
function commandFor(variant: Variant, program: string, args: string[]): Command {
  const path = `/t/${variant.name}/${program}`;
  return {
    image: baseImage(variant.platform),
    files: [{ from: compiled(variant, program), path }],
    args: [path, ...args],
    user: setting(program, 'user'),
    terminal: setting(program, 'terminal') === 'yes',
  };
}

/**
 * Runs all tests of a program, or only some. If one of them ends the program or hangs, the
 * ones after it run in a new container.
 */
async function runProgram(target: Target, variant: Variant, program: string, only: string[] = []): Promise<{ parts: Map<string, Part>; ms: number; broken?: string }> {
  const parts = new Map<string, Part>();
  const limit = Number(setting(program, 'limit') ?? 30);
  let ms = 0;
  let args = only;
  for (let attempt = 0; attempt < 12; attempt++) {
    const command = commandFor(variant, program, args);
    const outcome = await target.run(command, limit);
    // A terminal ends lines like a typewriter.
    if (command.terminal) outcome.stdout = outcome.stdout.replaceAll('\r\n', '\n');
    ms += outcome.ms;
    const printed = split(outcome.stdout);
    const last = [...printed.keys()].at(-1) ?? '';
    for (const [name, output] of printed) if (name && name !== 'end') parts.set(name, { verdict: 'pass', output });
    if (last === 'end') return { parts, ms };

    const reason = why(outcome);
    if (!last) return { parts, ms, broken: withLog(`${reason}\n${tail(outcome.stdout + outcome.stderr)}`.trim(), outcome) };
    parts.set(last, {
      verdict: outcome.broken ? 'broken' : outcome.timedOut ? 'timeout' : 'crash',
      output: printed.get(last) ?? '',
      details: withLog(`${reason}\n${tail(outcome.stderr)}`.trim(), outcome),
    });
    args = only.length ? only.slice(only.indexOf(last) + 1) : ['-a', last];
    if (args.length === 0) break;
  }
  return { parts, ms };
}

function why(outcome: Outcome): string {
  if (outcome.broken) return outcome.broken;
  if (outcome.hangs) return 'It hangs: no program does anything any more.';
  if (outcome.timedOut) return 'It did not end in time.';
  return `It ended with ${outcome.code} before the last test was done.`;
}

const tail = (text: string): string => (text.length > 1500 ? `...${text.slice(-1500)}` : text);

const worst: Verdict[] = ['broken', 'timeout', 'crash', 'differs', 'pass', 'skipped'];

async function check(target: Target, variant: Variant, program: string, id: string, only?: string): Promise<Result> {
  const wanted = readExpected(program, variant.name);
  if (!wanted) return { id, verdict: 'skipped', details: 'Nothing is recorded yet. Use --record.' };
  // QEMU only stands between real Docker and an amd64 program. Our machine has to get these right.
  const wrong = target.name === 'docker' ? wrongInQemu(program, variant) : [];
  const names = [...wanted.keys()].filter((name) => name && (!only || name === only));
  const chosen = names.filter((name) => !wrong.includes(name));
  if (chosen.length === 0) return { id, verdict: 'skipped', details: 'QEMU does not do this like Linux.' };
  const { parts, ms, broken } = await runProgram(target, variant, program, only || wrong.length ? chosen : []);
  if (broken) return { id, verdict: 'broken', ms, details: broken };
  const results: NonNullable<Result['parts']> = [];
  for (const name of names) {
    if (wrong.includes(name)) {
      results.push({ name, verdict: 'skipped', details: 'QEMU does not do this like Linux.' });
      continue;
    }
    const part = parts.get(name) ?? { verdict: 'crash', output: '', details: 'It did not run, because the tests before it failed.' };
    let different = difference(wanted.get(name)!, part.output);
    if (different && setting(program, 'trace')) different = await trace(target, variant, program, name, different);
    const verdict = part.verdict === 'pass' && different ? 'differs' : part.verdict;
    results.push({ name, verdict, details: [part.details, different].filter(Boolean).join('\n') || undefined });
  }
  const verdict = worst.find((one) => results.some((part) => part.verdict === one)) ?? 'pass';
  return { id, verdict, ms, parts: results };
}

/**
 * Programs with random steps only print hashes. This runs the first seed that is different
 * again, on both sides, and prints every step until something is different. See `random.h`.
 */
async function trace(target: Target, variant: Variant, program: string, test: string, hashes: string): Promise<string> {
  const seed = /^- seed (\d+)/m.exec(hashes)?.[1];
  if (!seed) return hashes;
  const command = commandFor(variant, program, ['@trace', test, seed]);
  // Every variant has to do the same, and arm64 has no QEMU in between.
  const judge = variants.find(({ name }) => name === variant.name.replace('amd64', 'arm64'))!;
  await compile(judge, [program]);
  const [linux, ours] = await Promise.all([
    new Docker().run(commandFor(judge, program, ['@trace', test, seed]), 60),
    target.run(command, 60),
  ]);
  const a = linux.stdout.split('\n');
  const b = ours.stdout.split('\n');
  const at = a.findIndex((line, index) => line !== b[index]);
  if (at === -1) return `${hashes}\nBut it is the same when only seed ${seed} runs.`;
  const show = (lines: string[], from: number, to: number, mark: string): string[] =>
    lines.slice(Math.max(0, from), to).map((line) => `${mark} ${line}`);
  return [
    `Seed ${seed}, line ${at + 1}. Repeat it with: ${command.args.join(' ')}`,
    ...show(a, at - 25, at, ' '),
    ...show(a, at, at + 3, '-'),
    ...show(b, at, at + 3, '+'),
  ].join('\n');
}

/** Stores what real Linux prints, after checking that it is always the same. */
async function record(docker: Target, variant: Variant, program: string): Promise<string | null> {
  const isFirst = firstOf(program) === variant;
  const main = isFirst ? null : readExpected(program, firstOf(program).name);
  if (!isFirst && !main) return `Record ${firstOf(program).name} first.`;
  const wrong = wrongInQemu(program, variant);
  const names = wrong.length ? [...main!.keys()].filter((name) => !wrong.includes(name)) : [];
  // Without names, all tests would run.
  const seen = wrong.length && names.length === 0 ? new Map() : await runOften(docker, variant, program, names);
  if (typeof seen === 'string') return seen;
  const tests: Tests = wrong.length ? new Map([...main!].map(([name, text]) => [name, seen.get(name) ?? text])) : seen;
  writeExpected(program, variant.name, tests, isFirst);

  if (variant.platform === 'amd64') {
    const own = [...tests].filter(([name, text]) => main && main.get(name) !== text).map(([name]) => name);
    if (own.length) console.log(`${program} on ${variant.name} is not as on arm64: ${own.join(' ')}. Is that right, or wrong in qemu?`);
  }
  return null;
}

/** What the tests always print, or what went wrong. */
async function runOften(docker: Target, variant: Variant, program: string, names: string[]): Promise<Tests | string> {
  let first: Tests | undefined;
  const runOnce = async (names: string[]): Promise<string | null> => {
    const { parts, broken } = await runProgram(docker, variant, program, names);
    if (broken) return broken;
    const bad = [...parts].find(([, part]) => part.verdict !== 'pass');
    if (bad) return `${bad[0]}: ${bad[1].details}\n${tail(bad[1].output)}`;
    first ??= new Map([...parts].map(([name, { output }]) => [name, output]));
    for (const [name, { output }] of parts) {
      const changed = difference(first.get(name) ?? '', output);
      if (changed) return `${name} does not always print the same:\n${changed}`;
    }
    return null;
  };
  for (let i = 0; i < 3; i++) {
    const problem = await runOnce(names);
    if (problem) return problem;
  }
  // Every second test, and then the others: no test may need what the one before it did.
  const all = [...first!.keys()];
  for (const odd of [0, 1]) {
    const half = all.filter((_, index) => index % 2 === odd);
    const problem = half.length ? await runOnce(half) : null;
    if (problem) return `Without the test before it: ${problem}`;
  }
  return first!;
}

function report(results: Result[]): string {
  const byName = new Map(results.map((result) => [result.id, result]));
  const used = variants.filter(({ name }) => results.some(({ id }) => id.startsWith(`guest/${name}/`)));
  const lines = ['## Guest programs', '', 'Tests that pass, for each program and each way to compile it.', ''];
  lines.push(`| Program | ${used.map(({ name }) => name).join(' | ')} |`, `|---|${'---|'.repeat(used.length)}`);
  const failures = new Map<string, string[]>();
  for (const program of allPrograms) {
    const cells = used.map(({ name }) => {
      const result = byName.get(`guest/${name}/${program}`);
      if (!result) return '';
      if (!result.parts) return result.verdict === 'skipped' ? '' : '**does not start**';
      for (const part of result.parts) {
        if (part.verdict === 'pass') continue;
        const key = `${program}/${part.name}`;
        failures.set(key, [...(failures.get(key) ?? []), `${name.replace('arm64-', '')} ${part.verdict}`]);
      }
      const passed = result.parts.filter(({ verdict }) => verdict === 'pass').length;
      return passed === result.parts.length ? `${passed}` : `**${passed} of ${result.parts.length}**`;
    });
    if (cells.some(Boolean)) lines.push(`| ${program} | ${cells.join(' | ')} |`);
  }
  if (failures.size) {
    lines.push('', '### What fails', '');
    for (const [name, where] of failures) lines.push(`- \`${name}\`: ${where.join(', ')}`);
  }
  return lines.join('\n');
}

export const guest: Suite = {
  name: 'guest',
  async prepare(ids) {
    for (const variant of variants) {
      await compile(variant, programsFor(variant).filter((program) => ids.includes(`guest/${variant.name}/${program}`)));
    }
  },
  groupOf: (id) => `Guest programs, ${id.split('/')[1].split('-')[0]}`,
  report,
  cases: () =>
    variants.flatMap((variant) =>
      programsFor(variant).map((program): Case => {
        const id = `guest/${variant.name}/${program}`;
        return {
          id,
          run: (target, part) => check(target, variant, program, id, part),
          record: (docker) => record(docker, variant, program),
          command: (part) => commandFor(variant, program, part ? [part] : []),
          show: async () => {
            const user = setting(program, 'user');
            const command = `${user ? `--user ${user} ` : ''}guest-${variant.platform} /t/${variant.name}/${program} TEST`;
            return `node tests/run.ts --try ${command}\nnode machine/cli.ts run --strace ${command}`;
          },
        };
      }),
    ),
};
