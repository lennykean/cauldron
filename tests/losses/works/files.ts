// Files that a program makes safe with fsync, in a volume and in a container.
import { docker, follow, keep } from '../cauldron.ts';
import type { Confirmed, Finding, Work } from '../work.ts';
import { program } from './programs.ts';

const FOLDERS = ['/data', '/own'];

interface Look {
  [folder: string]: {
    files: Record<string, { size: number | null; version: number | null; whole: boolean; planned: number }>;
    log: { numbers: number[]; strange: string[]; rest: number };
  };
}

export function files(): Work {
  const python = ['python', '-c', program('files.py')];
  /** By path. A version with `isGone` says that the file was removed. */
  let confirmed = new Map<string, Confirmed & { isGone: boolean }>();
  /** The lines of each log. */
  let lines = new Map<string, Confirmed[]>();
  let version = 0;

  return {
    name: 'files',

    async prepare(cauldron) {
      await keep(cauldron, 'files', ['-v', 'files:/data'], 'python:3.13-alpine', ['sleep', '1000000']);
    },

    async work(cauldron, random, note) {
      const problem = await follow(cauldron, 'files', [...python, 'work', `${random(1 << 30)}`, `${version}`, ...FOLDERS], (line) => {
        const [what, path, number] = line.split(' ');
        if (what === 'full') return;
        const now = { version: Number(number), at: performance.now() };
        version = now.version;
        note();
        if (what === 'appended') lines.set(path!, [...(lines.get(path!) ?? []), now]);
        else confirmed.set(path!, { ...now, isGone: what === 'removed' });
      });
      if (problem.includes('Traceback')) throw new Error(problem);
      return problem;
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      await docker(cauldron, ['start', 'files']);
      const look: Look = JSON.parse(await docker(cauldron, ['exec', 'files', ...python, 'look', ...FOLDERS]));
      const now: typeof confirmed = new Map();
      const nowLines: typeof lines = new Map();
      const add = (kind: Finding['kind'], text: string, at?: number) => found.push({ kind, text, wasSafe: true, ...(at !== undefined && { age: end - at }) });

      for (const [folder, { files, log }] of Object.entries(look)) {
        for (const [path, { size, version: actual, whole, planned }] of Object.entries(files)) {
          const last = confirmed.get(path);
          const hadBegun = planned > (last?.version ?? 0);
          version = Math.max(version, actual ?? 0, planned);
          const expected = last && `version ${last.version}${last.isGone ? ' had removed it' : ''}`;
          if (size === null) {
            if (last && !last.isGone && !hadBegun) add('lost', `${path} is gone, ${expected} was confirmed`, last.at);
            now.set(path, { version: planned, at: -Infinity, isGone: true });
            continue;
          }
          if (!whole && !hadBegun) add('damaged', `${path} has ${size} bytes that nobody has written like this, it says version ${actual}, ${expected ?? 'and nothing was confirmed'}`);
          if (whole && last && actual! < last.version) add('lost', `${path} has version ${actual}, ${expected}`, last.at);
          now.set(path, { version: whole ? actual! : planned, at: -Infinity, isGone: false });
        }
        const path = `${folder}/log`;
        const there = new Set(log.numbers);
        const missing = (lines.get(path) ?? []).filter(({ version }) => !there.has(version));
        if (missing.length) add('lost', `${path} misses ${missing.length} lines, the first is ${missing[0]!.version}`, missing[0]!.at);
        if (log.strange.length) add('damaged', `${path} has lines that nobody has written: ${JSON.stringify(log.strange)}`);
        if (log.numbers.some((number, index) => index > 0 && number <= log.numbers[index - 1]!)) add('damaged', `${path} has lines twice, or in another order`);
        version = Math.max(version, log.numbers.at(-1) ?? 0);
        nowLines.set(path, log.numbers.map((number) => ({ version: number, at: -Infinity })));
      }
      confirmed = now;
      lines = nowLines;
      return found;
    },
  };
}
