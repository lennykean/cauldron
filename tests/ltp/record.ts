// Records what every test does in real Docker.
//   node tests/ltp/record.ts                    all that have not run often enough
//   node tests/ltp/record.ts ltp/pipe ltp/tee   these again, from the start
//   node tests/ltp/record.ts --once             only those that never ran
//   node tests/ltp/record.ts --alone ltp/pipe   with a container for each run
//   node tests/ltp/record.ts --jobs 3 --cpus 4  faster, if nobody else needs the PC
//
// Many tests share a container, one after the other: when the PC is busy, starting one takes
// ten seconds, and this needs thousands of runs. If the runs of a test differ, it runs three
// times in containers of its own, and only that counts. Each run is written down at once,
// so this can be stopped and started again at any time.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { getImage } from '../src/images.ts';
import { commandOf, judge, recordSeconds, type Seen, summarize } from '../src/ltp.ts';
import { cacheFolder } from '../src/paths.ts';
import { inParallel, run } from '../src/processes.ts';
import { type Behavior, type Expected, readExpected, writeExpected } from './expected.ts';

interface Run extends Seen {
  name: string;
  command?: string;
  /** How long it took, and how much time of a CPU. */
  ms: number;
  cpuMs: number;
  /** Whether it had a container of its own. */
  alone: boolean;
}

const { values: options, positionals: filters } = parseArgs({
  allowPositionals: true,
  options: {
    jobs: { type: 'string', default: '1' },
    cpus: { type: 'string', default: '1' },
    alone: { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
  },
});

/** Our machine has 512 threads for all containers together. */
const maxProcesses = 500;
const testsPerContainer = 40;
/** How many runs it takes to believe a result. For what is not here, one is enough. */
const enough: Partial<Record<Behavior, number>> = options.once ? {} : { pass: 3, fail: 2, broken: 2, timeout: 2 };

const table = readExpected();
const chosen = [...table.values()].filter(({ name, behavior }) =>
  filters.length ? filters.some((filter) => `ltp/${name}`.includes(filter)) : behavior !== 'omitted');

const log = join(cacheFolder, 'ltp-runs.jsonl');
const all: Run[] = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
const names = new Set(chosen.map(({ name }) => name));
const runs = new Map<string, Run[]>();
const known = filters.length ? all.filter(({ name }) => !names.has(name)) : all;
if (known.length < all.length) writeFileSync(log, known.map((one) => `${JSON.stringify(one)}\n`).join(''));
for (const one of known) if (table.get(one.name)?.command === one.command) runs.set(one.name, [...(runs.get(one.name) ?? []), one]);

const runsOf = ({ name }: Expected): Run[] => runs.get(name) ?? [];
const isSame = (some: Run[]): boolean => new Set(some.map(({ behavior }) => behavior)).size === 1;

/** What still has to run, and whether it needs a container of its own. */
function next(test: Expected): 'nothing' | 'shared' | 'alone' {
  const seen = runsOf(test);
  if (seen.length === 0) return options.alone ? 'alone' : 'shared';
  if (isSame(seen)) {
    if (seen.length >= (enough[seen[0].behavior] ?? 1)) return 'nothing';
    return options.alone ? 'alone' : 'shared';
  }
  return seen.filter(({ alone }) => alone).length < 3 ? 'alone' : 'nothing';
}

function store(): void {
  for (const test of chosen) {
    const seen = runsOf(test);
    const own = seen.filter(({ alone }) => alone);
    const count = isSame(seen) || own.length < 3 ? seen : own;
    if (count.length) table.set(test.name, summarize(test, count, Math.min(...count.map(({ ms }) => ms))));
  }
  writeExpected(table.values());
}

/** Runs in the container. Takes pairs of a name and a command, which has a tab between its words. */
const script = `
number() { IFS=' ' read -r _ value <"/sys/fs/cgroup/$1"; echo "$value"; }
now() { IFS=' ' read -r value _ </proc/uptime; echo "$value"; }
IFS='	'
while [ $# -gt 0 ]; do
  printf '\\n@@ begin %s\\n' "$1"
  before="$(now) $(number cpu.stat) $(number pids.events)"
  timeout -s KILL ${recordSeconds} $2 </dev/null
  code=$?
  printf '\\n@@ end %s %s %s %s %s\\n' $code "$before" "$(now)" "$(number cpu.stat)" "$(number pids.events)"
  # What a test leaves behind must not disturb the next one.
  kill -KILL -1
  rm -rf /tmp/* /dev/shm/*
  shift 2
done 2>/dev/null`;

const containers = new Set<string>();
process.on('exit', () => {
  if (containers.size) execFileSync('docker', ['rm', '-f', ...containers], { stdio: 'ignore' });
});

async function runBatch(tests: Expected[], alone: boolean): Promise<void> {
  const { reference } = await getImage('ltp-arm64');
  const pairs = tests.flatMap((test) => [test.name, commandOf(test, 1).args.join('\t')]);
  const name = `cauldron-testrig-ltp-${randomBytes(6).toString('hex')}`;
  containers.add(name);
  // The lowest weight, so that others come first.
  const args = ['run', '--rm', '--name', name, '--pull', 'never', '--memory', '2g', '--cpus', options.cpus, '--cpu-shares', '64',
    '--pids-limit', String(maxProcesses), '--hostname', 'test', '--network', 'none', '--env', 'LTP_TIMEOUT_MUL=1',
    reference, '/opt/ltp/run', 'sh', '-c', script, 'sh', ...pairs];
  const finished = await run('docker', args, {
    limitSeconds: 3600,
    maxOutput: 256 << 20,
    onTimeout: () => void run('docker', ['rm', '-f', name], { limitSeconds: 300 }),
  });
  containers.delete(name);
  if (finished.code === 125) throw new Error(finished.stderr.toString());
  const parts = finished.stdout.toString().split(/^@@ begin (.*)\n/m).slice(1);
  if (parts.length === 0) throw new Error(`The container did not start ${tests[0].name}.\n${finished.stderr}`);
  for (let i = 0; i < parts.length; i += 2) add(table.get(parts[i])!, parts[i + 1], alone);
  store();
}

function add(test: Expected, output: string, alone: boolean): void {
  const end = /\n@@ end (\d+) ([\d.]+) (\d+) (\d+) ([\d.]+) (\d+) (\d+)\n/.exec(output);
  const [code, start, cpuBefore, refusedBefore, stop, cpuAfter, refusedAfter] = end ? end.slice(1).map(Number) : [];
  const ms = end ? Math.round((stop - start) * 1000) : 0;
  let seen: Seen;
  // It ended the shell too, or the whole container.
  if (!end) seen = { behavior: 'broken', passed: 0, reason: 'It ended all processes of its container' };
  else if (refusedAfter > refusedBefore) seen = { behavior: 'omitted', passed: 0, reason: `Needs more than ${maxProcesses} processes` };
  else seen = judge(test, { code, stdout: output.slice(0, end.index), stderr: '', ms, timedOut: ms >= recordSeconds * 1000 });
  const one: Run = { name: test.name, command: test.command, ...seen, ms, cpuMs: end ? Math.round((cpuAfter - cpuBefore) / 1000) : 0, alone };
  runs.set(test.name, [...runsOf(test), one]);
  appendFileSync(log, `${JSON.stringify(one)}\n`);
}

for (let round = 1; ; round++) {
  const shared = chosen.filter((test) => next(test) === 'shared');
  const alone = chosen.filter((test) => next(test) === 'alone');
  if (shared.length + alone.length === 0) break;
  const start = performance.now();
  // Each container gets tests from everywhere in the list. Neighbors are about the same call,
  // and would find what the ones before them left behind. Each round has another order.
  const count = Math.ceil(shared.length / testsPerContainer);
  const batches = Array.from({ length: count }, (_, i) => shared.filter((_, index) => index % count === i));
  if (round % 2 === 0) for (const batch of batches) batch.reverse();
  await inParallel(batches, Number(options.jobs), (batch) => runBatch(batch, false));
  await inParallel(alone, Number(options.jobs), (test) => runBatch([test], true));
  console.log(`Round ${round}: ${shared.length} tests in ${count} containers, ${alone.length} in their own, ${Math.round((performance.now() - start) / 1000)} s`);
}

const counts = new Map<string, number>();
for (const { behavior } of table.values()) counts.set(behavior, (counts.get(behavior) ?? 0) + 1);
console.log([...counts].map(([behavior, count]) => `${count} ${behavior}`).join(', '));
