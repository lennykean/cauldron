// How fast our machine is, compared with real Docker: `--speed`.
//
// A busy PC makes everything slower, but not everything by the same factor: macOS prefers a browser to
// Docker's VM. So both sides run by turns, and only while nothing else does.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { Docker } from './docker.ts';
import { OurMachine } from './our-machine.ts';
import { testsFolder, tree } from './paths.ts';
import type { Case, Target } from './types.ts';

interface Measurement {
  when: string;
  commit: string;
  /** How many programs wanted to run at the same time, on average. */
  load: number;
  cpu: string;
  /** Milliseconds, in the order in which they were measured. The first one of ours is in a new browser. */
  ours: number[];
  docker: number[];
}

const file = join(testsFolder, 'speed.json');
const ROUNDS = 4;

const readAll = (): Record<string, Measurement> => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});

/** One line for each case, so that people can read what has changed. */
function writeAll(all: Record<string, Measurement>): void {
  const lines = Object.entries(all).map(([id, one]) => `  ${JSON.stringify(id)}: ${JSON.stringify(one)}`);
  writeFileSync(file, `{\n${lines.join(',\n')}\n}\n`);
}

export const isBusy = (): boolean => loadavg()[0] > availableParallelism() / 2;

async function measure(one: Case): Promise<{ ours: number[]; docker: number[] } | string> {
  const ours = new OurMachine('chromium');
  const times: Record<string, number[]> = { chromium: [], docker: [] };
  try {
    for (let round = 0; round < ROUNDS; round++) {
      for (const target of [new Docker(), ours] as Target[]) {
        const { verdict, ms, details } = await one.run(target);
        if (verdict !== 'pass') return `It does something else on ${target.name}: ${details}`;
        times[target.name].push(ms!);
      }
    }
  } finally {
    await ours.close();
  }
  return { ours: times.chromium, docker: times.docker };
}

/** Measures these cases, and stores the times for STATUS.md, unless the PC is busy. */
export async function measureSpeed(cases: Case[]): Promise<number> {
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: tree, encoding: 'utf8' }).trim();
  let problems = 0;
  for (const one of cases) {
    const wasBusy = isBusy();
    const times = await measure(one);
    if (typeof times === 'string') {
      problems++;
      console.log(`${one.id}: ${times}`);
      continue;
    }
    console.log(`${one.id}: ours ${times.ours.join(', ')} ms, Docker ${times.docker.join(', ')} ms`);
    if (wasBusy || isBusy()) {
      console.log(`    Not stored, because the PC is busy (load ${loadavg()[0].toFixed(0)}).`);
      continue;
    }
    const load = Math.round(loadavg()[0] * 10) / 10;
    writeAll({ ...readAll(), [one.id]: { when: new Date().toISOString(), commit, load, cpu: cpus()[0].model, ...times } });
  }
  return problems ? 1 : 0;
}

// --- For STATUS.md ----------------------------------------------------------------------

const seconds = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : `${ms} ms`);

function median(times: number[]): number {
  const sorted = times.toSorted((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function line({ id, measures }: Case, { ours, docker }: Measurement): string {
  const [first, ...others] = ours;
  // Real Docker's times are only exact to 10 ms.
  const factor = median(others) / Math.max(median(docker), 10);
  const cells = [seconds(first), seconds(median(others)), seconds(median(docker)), `${factor < 10 ? factor.toFixed(1) : Math.round(factor)}×`];
  return `| ${id.split('/')[1]} | ${measures!.what} | ${cells.join(' | ')} |`;
}

const headings = {
  start: ['From the start of a container to its first useful answer', 'Also with its end. The image is there already.'],
  work: ['Work', 'The time of the command alone, without the start of its container.'],
};

/** A section in Markdown, or nothing if nobody has measured yet. */
export function speedReport(cases: Case[]): string[] {
  const all = readAll();
  const measured = cases.filter(({ id, measures }) => measures && all[id]);
  if (!measured.length) return [];
  const times = measured.map(({ id }) => all[id]);
  const days = [...new Set(times.map(({ when }) => new Date(when).toLocaleDateString('sv')))].sort();
  const lines = [
    '', '## Speed', '',
    `Measured in Chromium and in real Docker by turns, on a quiet PC (${times[0].cpu}, ${days.join(', ')}). Docker runs arm64 programs directly on the CPU, our machine translates them. The first time is in a new browser that has never seen the image. The others are medians.`,
  ];
  for (const kind of ['start', 'work'] as const) {
    const own = measured.filter(({ measures }) => measures!.kind === kind);
    if (!own.length) continue;
    const [title, text] = headings[kind];
    lines.push('', `### ${title}`, '', text, '', '| Image | What | First time | Then | In Docker | |', '|---|---|---|---|---|---|');
    lines.push(...own.map((one) => line(one, all[one.id])));
  }
  return lines;
}
