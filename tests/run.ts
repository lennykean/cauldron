// Runs programs on our machine, and compares them with real Docker. See README.md.
import { basename } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { finish } from '../tools/finish.ts';
import { compareCalls, traceOnLinux } from './src/calls.ts';
import { causes } from './src/causes.ts';
import { difference } from './src/difference.ts';
import { Docker } from './src/docker.ts';
import { guest } from './src/guest.ts';
import { images, imagesAmd64 } from './src/image-commands.ts';
import { ltp } from './src/ltp.ts';
import { OurMachine } from './src/our-machine.ts';
import { inParallel } from './src/processes.ts';
import { Recorder, compareRuns, count, indent, loadRun } from './src/results.ts';
import { leaveRoomForOthers, withSlot } from './src/slots.ts';
import { isBusy, measureSpeed } from './src/speed.ts';
import { writeStatus } from './src/status.ts';
import type { Case, Command, Result, Suite, Target } from './src/types.ts';

const help = `Usage: node tests/run.ts [FILTER...] [options]

A filter is a part of a name: guest, guest/arm64-static, signals, images/python.
A single test in a guest program: guest/arm64-static/signals/nested
The first useful answer of each image, such as the first page of nginx: first-answers
Without a filter, everything for arm64 runs, except the thousands of tests in ltp/.

       node tests/run.ts --try IMAGE [COMMAND...] [--on TARGET]
Runs a command in an image on real Docker and on our machine, and shows both. With
--on docker, it only runs there. Example: --try guest-arm64 /t/arm64-static/hello data

  --on TARGET      node (our machine in Node, with files in memory), disk (the same with files
                   on a disk, as in the product), chromium, docker, or mock (the emulator on
                   a small kernel in JavaScript, for work on the CPU). Default: node.
                   mock-moving also saves and loads the program ten times a second. mock-1g and
                   mock-3g use the emulators for programs that reach far up in their memory
  --chromium       the same as --on chromium
  --record         runs on real Docker, and stores the results as what we expect
  --jobs N         how many run at the same time. Default: 3
  --quick          only the few that need the least
  --first N        only the first N of each image or variant. The simplest come first
  --all            also tests of ltp that fail in real Docker. They have to fail in the same way
  --full           shows long differences completely
  --fresh          a new machine for each container, on node, disk and chromium
  --rewind SEED    saves the machine and goes back at random moments while a program runs, on
                   node, disk and chromium. The program has to print the same as always
  --asleep         every process gives up its memory whenever it waits for more than a moment, on
                   node, disk and chromium. The program has to print the same as always
  --list           only lists the names
  --show           shows how to run it by hand
  --calls          also compares the system calls, and shows the first ones that are different.
                   For a single test, or with --try. Only arm64
  --compare A [B]  compares two runs, and fails if something broke. A and B are parts
                   of the names in .work/results, or last, last-1 and so on
  --causes [RUN]   sorts the failures of a run by what they have in common
  --status         writes STATUS.md from the newest results of this branch
  --speed          measures how long things take in Chromium and in real Docker, by turns, and
                   stores that in speed.json for STATUS.md. Needs a quiet PC
  --user, --env, --limit SECONDS, --terminal     for --try`;

const { values: options, positionals: filters } = parseArgs({
  allowPositionals: true,
  options: {
    on: { type: 'string', default: 'node' },
    chromium: { type: 'boolean' },
    record: { type: 'boolean' },
    jobs: { type: 'string', default: '3' },
    quick: { type: 'boolean' },
    first: { type: 'string' },
    all: { type: 'boolean' },
    full: { type: 'boolean' },
    fresh: { type: 'boolean' },
    rewind: { type: 'string' },
    asleep: { type: 'boolean' },
    calls: { type: 'boolean' },
    list: { type: 'boolean' },
    show: { type: 'boolean' },
    compare: { type: 'boolean' },
    causes: { type: 'boolean' },
    status: { type: 'boolean' },
    speed: { type: 'boolean' },
    try: { type: 'boolean' },
    user: { type: 'string' },
    env: { type: 'string', multiple: true },
    limit: { type: 'string', default: '60' },
    terminal: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const suites: Suite[] = [guest, images, imagesAmd64, ltp];

/** The first cases of each image, or of each variant of the guest programs. */
function firstOfEach(cases: Case[], count: number): Case[] {
  const seen = new Map<string, number>();
  return cases.filter(({ id }) => {
    const group = id.split('/', 2).join('/');
    const position = (seen.get(group) ?? 0) + 1;
    seen.set(group, position);
    return position <= count;
  });
}

/** The cases that somebody asked for. A filter can also name a single test in a case. */
function choose(): { chosen: Case; part?: string }[] {
  let all = suites.flatMap((suite) => suite.cases(options.all)).filter(({ quick }) => quick || !options.quick);
  if (options.first) all = firstOfEach(all, Number(options.first));
  if (filters.length === 0) {
    const isNormal = ({ id, quick }: Case): boolean => !id.includes('amd64') && (quick || !id.startsWith('ltp/'));
    return all.filter(isNormal).map((chosen) => ({ chosen }));
  }
  const found = new Map<string, { chosen: Case; part?: string }>();
  for (const filter of filters) {
    const before = found.size;
    for (const chosen of all) {
      if (chosen.id.includes(filter) || chosen.group === filter) found.set(chosen.id, { chosen });
      else if (filter.startsWith(`${chosen.id}/`)) found.set(filter, { chosen, part: filter.slice(chosen.id.length + 1) });
    }
    if (found.size === before) console.error(`Nothing new matches "${filter}".`);
  }
  return [...found.values()];
}

async function openTarget(name: string): Promise<Target> {
  switch (name) {
    case 'docker':
      return new Docker();
    case 'mock':
      return new (await import('./src/mock.ts')).Mock();
    case 'mock-moving':
      return new (await import('./src/mock.ts')).Mock({ name, moveEvery: 100 });
    case 'mock-1g':
    case 'mock-3g':
      return new (await import('./src/mock.ts')).Mock({ name, emulator: name.replace('mock', 'emulator') });
    case 'node':
    case 'disk':
    case 'chromium':
      return new OurMachine(name, { fresh: options.fresh, asleep: options.asleep, rewind: options.rewind === undefined ? undefined : Number(options.rewind) });
    default:
      throw new Error(`There is no target "${name}".`);
  }
}

function print(result: Result): void {
  const expected = result.expectedMs === undefined ? '' : `, Docker ${result.expectedMs} ms`;
  const cpu = result.cpuMs === undefined ? '' : ` (CPU ${result.cpuMs} ms)`;
  const time = result.ms === undefined ? '' : ` ${result.ms} ms${cpu}${expected}`;
  console.log(`${result.verdict.toUpperCase().padEnd(8)} ${result.id}${time}`);
  const shorten = (text: string): string => {
    const lines = text.split('\n');
    if (options.full || lines.length <= 16) return text;
    return [...lines.slice(0, 15), `... ${lines.length - 15} more lines, see the result file or use --full`].join('\n');
  };
  if (result.verdict !== 'pass' && result.details) console.log(indent(shorten(result.details), 4));
  for (const part of result.parts ?? []) {
    if (part.verdict === 'pass') continue;
    console.log(`    ${part.verdict} [${part.name}]`);
    if (part.details) console.log(indent(shorten(part.details), 6));
  }
}

/** Runs one command on both sides. */
async function tryCommand(target: Target | null, [image, ...args]: string[]): Promise<number> {
  const { user, env, terminal } = options;
  const input = process.stdin.isTTY ? undefined : await text(process.stdin);
  const command = { image, args, entrypoint: true, user, env, terminal, input };
  const limit = Number(options.limit);
  if (options.calls) {
    console.log(await callsOf(target, command, limit));
    return 0;
  }
  const outcomes = await Promise.all([new Docker(), target].filter((one) => one !== null).map(async (one) => {
    const { code, stdout, stderr, ms, timedOut, broken } = await one.run(command, limit);
    const end = broken ?? (timedOut ? `no end after ${limit} seconds` : `exit ${code}`);
    return { name: one.name, ms, text: `${stdout}${stderr ? `--- stderr\n${stderr}` : ''}--- ${end}` };
  }));
  await target?.close();
  const [docker, ours] = outcomes;
  console.log(docker.text);
  const times = outcomes.map(({ name, ms }) => `${name} ${ms} ms`).join(', ');
  const different = ours && difference(docker.text, ours.text, options.full ? 10_000 : 60);
  if (ours) console.log(different ? `\nDifferent on ${ours.name}:\n${different}` : `\nThe same on ${ours.name}.`);
  console.log(times);
  return different ? 1 : 0;
}

/** What a command prints, and which calls are different. With real Docker as the target, there should be none. */
async function callsOf(target: Target | null, command: Command, limit: number): Promise<string> {
  const docker = new Docker();
  const [linux, ours] = await Promise.all([
    traceOnLinux(docker, command, limit),
    target instanceof OurMachine ? target.trace(command, limit) : traceOnLinux(docker, command, limit),
  ]);
  const output = difference(linux.outcome.stdout, ours.outcome.stdout, options.full ? 10_000 : 30);
  const calls = compareCalls(linux.calls, ours.calls, options.full ? 10_000 : 40, options.full ? 1000 : 3);
  const ending = ours.outcome.broken ?? (ours.outcome.timedOut ? 'It did not end in time.' : `exit ${ours.outcome.code}`);
  return [
    output ? `Output:\n${output}` : 'The output is the same.',
    calls || 'The calls are the same.',
    ending, ours.outcome.stderr,
  ].join('\n').trim();
}

async function main(): Promise<number> {
  if (options.help) {
    console.log(help);
    return 0;
  }
  if (options.causes) {
    console.log(causes(loadRun(filters[0] ?? 'last'), options.full ?? false));
    return 0;
  }
  if (options.compare) {
    const [before = 'last-1', after = 'last'] = filters;
    const { text, broke } = compareRuns(loadRun(before), loadRun(after));
    console.log(text);
    return broke ? 1 : 0;
  }
  if (options.try) return tryCommand(options.on === 'docker' ? null : await openTarget(options.on), filters);
  if (options.status) {
    console.log(writeStatus(suites));
    return 0;
  }
  const chosen = choose();
  if (options.list) {
    for (const { chosen: one, part } of chosen) console.log(part ? `${one.id}/${part}` : one.id);
    return 0;
  }
  if (options.show) {
    for (const { chosen: one } of chosen) console.log(`# ${one.id}\n${(await one.show?.()) ?? '# It cannot say how.'}\n`);
    return 0;
  }
  if (options.calls) {
    const target = options.on === 'docker' ? null : await openTarget(options.chromium ? 'chromium' : options.on);
    for (const suite of suites) await suite.prepare?.(chosen.map(({ chosen: one }) => one.id));
    for (const { chosen: one, part } of chosen) {
      const command = one.command?.(part);
      console.log(`# ${one.id}${part ? `/${part}` : ''}`);
      console.log(command ? await callsOf(target, command, Number(options.limit)) : 'It is not a single command.');
    }
    await target?.close();
    return 0;
  }
  if (options.speed) {
    if (isBusy()) console.log('The PC is busy, so these times say little, and nothing is stored.');
    return measureSpeed(chosen.map(({ chosen: one }) => one).filter(({ measures }) => measures));
  }
  const jobs = Number(options.jobs);
  if (chosen.length > 30) leaveRoomForOthers();
  for (const suite of suites) {
    const ids = chosen.map(({ chosen: one }) => one.id).filter((id) => id.startsWith(`${suite.name}/`));
    if (ids.length) await suite.prepare?.(ids);
  }
  if (options.record) {
    const docker = new Docker();
    let failed = 0;
    // The first variant of a program says what the others are compared with.
    const recordAll = async (cases: Case[]): Promise<void> =>
      inParallel(cases, jobs, async ({ id, record }) => {
        // It runs several containers, one after the other, and should not wait in line for each of them.
        const problem = await withSlot('container', async () => record?.(docker)).catch((error: Error) => error.message);
        if (problem) failed++;
        console.log(problem ? `FAILED   ${id}\n${indent(problem, 4)}` : `recorded ${id}`);
      });
    const first = new Set<Case>();
    const names = new Set<string>();
    for (const { chosen: one } of chosen) {
      const name = one.id.startsWith('guest/') ? basename(one.id) : one.id;
      if (!names.has(name)) first.add(one);
      names.add(name);
    }
    await recordAll([...first]);
    await recordAll(chosen.map(({ chosen: one }) => one).filter((one) => !first.has(one)));
    return failed ? 1 : 0;
  }

  const target = await openTarget(options.chromium ? 'chromium' : options.on);
  const recorder = new Recorder(target.name, process.argv.slice(2), chosen.map(({ chosen: one }) => one.id));
  try {
    await inParallel(chosen, jobs, async ({ chosen: one, part }) => {
      const result = await one.run(target, part).catch(
        (error: Error): Result => ({ id: one.id, verdict: 'broken', details: error.stack }),
      );
      recorder.add(result);
      print(result);
    });
  } finally {
    await target.close();
  }
  recorder.save();
  const { results } = recorder;
  console.log(`\n${count(results)}\n${recorder.path}`);
  if (options.asleep && target instanceof OurMachine) console.log(`Processes have slept ${target.sleeps} times.`);
  return results.every(({ verdict }) => verdict === 'pass' || verdict === 'skipped') ? 0 : 1;
}

await finish(await main());
