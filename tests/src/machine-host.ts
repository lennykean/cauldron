// A process that keeps one machine, and runs one command after the other on it.
// `our-machine.ts` starts these, and ends them when something went wrong.
import { readFile } from 'node:fs/promises';
import type { CliMachine } from '../../machine/chrome/machine.ts';
import type { MachineOptions } from '../../machine/src/machine.ts';
import { type TraceEvent, TraceLog } from '../../machine/src/strace.ts';
import { type Answer, type Job, runJob, specFor } from './machine-job.ts';
import { type Kind, startMachine } from './machines.ts';

export interface Order extends Job {
  /** The tar file with the image's files. */
  archive: string;
  files: { from: string; path: string }[];
}

export interface Reply extends Answer {
  /** What the machine said to developers. */
  log: string;
  /** What each process has called, if this process was started for that. See `calls.ts`. */
  calls?: [pid: number, text: string][];
  /** How many times one of its processes has given up its memory, if this process was started for that. */
  sleeps?: number;
}

const [target, mode] = process.argv.slice(2) as [Kind, string?];
const strace = mode === 'strace';
const asleep = mode === 'asleep';
/** Every wait of more than a moment is long enough to sleep. Each memory is compared when it is back, see asleep.ts. */
const SLEEPS: MachineOptions = { patience: 5, pool: { sleepAfter: 5, longestRest: 5 }, checkMoments: true };
const traces = new Map<number, { log: TraceLog; text: string }>();
let log: string[] = [];
const say = (text: string): void => void log.push(text);

/** Each process has a log of its own, so that its calls stay in one piece. */
function addTrace(event: TraceEvent): void {
  let trace = traces.get(event.pid);
  if (!trace) {
    const created = { text: '', log: new TraceLog((text) => void (created.text += text), { color: false, times: false }) };
    trace = created;
    traces.set(event.pid, trace);
  }
  trace.log.add(event);
}

/** If a machine uses less than this part of a CPU for so long, its programs wait for something that never happens. */
const IDLE = { seconds: 10, share: 0.02 };

/** Ends when nothing happens any more. Programs that only sleep must not do so for longer. */
function watchIdle(): { idle: Promise<void>; stop: () => void } {
  const used = (): number => (({ user, system }) => user + system)(process.cpuUsage());
  let timer: ReturnType<typeof setInterval>;
  const idle = new Promise<void>((resolve) => {
    const seen = [used()]; // One for each second.
    timer = setInterval(() => {
      seen.push(used());
      if (seen.length <= IDLE.seconds) return;
      if (seen.at(-1)! - seen.shift()! < IDLE.seconds * IDLE.share * 1e6) resolve();
    }, 1000);
  });
  return { idle, stop: () => clearInterval(timer) };
}

let started: Promise<CliMachine> | undefined;

async function perform({ archive, files, ...job }: Order): Promise<Answer> {
  started ??= startMachine(target, { onLog: say, onBroken: (text) => say(`A program broke: ${text}`), strace, onTrace: (event) => addTrace(event as TraceEvent), ...(asleep && SLEEPS) });
  const machine = await started;
  const spec = specFor(job);
  await machine.createFrom(spec, archive);
  if (files.length) {
    await machine.addFiles(spec.id, await Promise.all(files.map(async ({ from, path }): Promise<Parameters<CliMachine['addFiles']>[1][0]> =>
      [path, { mode: 0o755, content: new Uint8Array(await readFile(from)) }])));
  }
  // Chrome's processes are not ours to measure.
  const watch = target === 'node' ? watchIdle() : undefined;
  const before = process.cpuUsage();
  const answer = await runJob(machine, spec, job, watch?.idle).finally(watch?.stop);
  if (target === 'node') {
    const { user, system } = process.cpuUsage(before);
    answer.cpuMs = Math.round((user + system) / 1000);
  }
  if (!answer.timedOut && !answer.broken) await machine.remove(spec.id);
  return answer;
}

let slept = 0;

/** How many there were since the last time. A machine that has broken does not answer. */
async function countSleeps(): Promise<number> {
  const { sleeps } = await (await started!).statistics().then(({ pool }) => pool, () => ({ sleeps: slept }));
  const before = slept;
  slept = sleeps;
  return sleeps - before;
}

process.on('message', async (order: Order | 'stop') => {
  if (order === 'stop') {
    // Chrome has a folder that has to go, and so has a disk. A machine in Node just ends with its process.
    setTimeout(() => process.exit(), 5000);
    await started?.then((machine) => machine.stop()).catch(() => {});
    process.exit();
  }
  log = [];
  const answer = await perform(order).catch((error: Error): Answer =>
    ({ code: null, stdout: '', stderr: '', ms: 0, timedOut: false, broken: error.stack ?? String(error) }));
  const reply: Reply = { ...answer, log: log.slice(-40).join('\n') };
  if (asleep) reply.sleeps = await countSleeps();
  if (strace) {
    reply.calls = [...traces].map(([pid, trace]) => {
      trace.log.flush();
      return [pid, trace.text];
    });
  }
  process.send!(reply);
});
// Without the runner, nobody would end this process, or its Chrome.
process.on('disconnect', () => process.exit());
