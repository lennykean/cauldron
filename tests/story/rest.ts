// Many containers run and nobody does anything. How much does the PC work for that, and for which of them?
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=12000 --time=900 node tests/story/rest.ts [--only nginx,grafana] [--rest 30] [--page FOLDER]
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { engineOf, start } from './containers.ts';

const { values: options } = parseArgs({
  options: {
    only: { type: 'string' },
    /** How long to leave them alone before measuring, in seconds. */
    rest: { type: 'string', default: '30' },
    time: { type: 'string', default: '10' },
    page: { type: 'string' },
    /** Goes on measuring once a minute after the last one. */
    minutes: { type: 'string', default: '0' },
    /** Writes a trace of the browser's threads there at the end, over 5 s. */
    trace: { type: 'string' },
    /** Measures only at the end, and not after each. */
    together: { type: 'boolean', default: false },
  },
});
const ALPINE = 'alpine:3.20.5';
const loop = (command: string) => ({ Image: ALPINE, Cmd: ['sh', '-c', `while :; do ${command}; done`] });
const ALL: Record<string, { Image: string; Cmd?: string[]; Env?: string[] }> = {
  nginx: { Image: 'nginx:latest' },
  redis: { Image: 'redis:latest' },
  postgres: { Image: 'postgres:latest', Env: ['POSTGRES_PASSWORD=x'] },
  grafana: { Image: 'grafana/grafana:latest' },
  kuma: { Image: 'louislam/uptime-kuma:1' },
  gitea: { Image: 'gitea/gitea:latest' },
  adminer: { Image: 'adminer:latest' },
  worker1: loop('sleep 5'),
  worker2: loop('sleep 5'),
  worker3: loop('date; sleep 1'),
  noisy: loop('echo noise; sleep 0.1'),
  maria: { Image: 'mariadb:latest', Env: ['MARIADB_ROOT_PASSWORD=x'] },
  mongo: { Image: 'mongo:latest' },
};
const names = options.only?.split(',') ?? Object.keys(ALL);
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
const { page } = editor;
const engine = await engineOf(page);

/** CPU time in seconds of each process of this browser. (The threads have no names, and come and go.) */
function processes(): Map<string, number> {
  const all = execFileSync('ps', ['-axo', 'pid=,ppid=,time=,command=']).toString().trim().split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+([\d:.]+)\s+(.*)/.exec(line)!);
  const root = page.browser().process()!.pid!;
  const mine = all.filter(([, pid, parent]) => Number(pid) === root || Number(parent) === root);
  const seconds = (time: string) => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  return new Map(mine.map(([, pid, , time, command]) => [`${/--type=([\w-]+)/.exec(command)?.[1] ?? 'browser'} ${pid}`, seconds(time)]));
}

async function measure(title: string): Promise<void> {
  const [before, first, since] = [processes(), await engine.cauldron.machine(), performance.now()];
  await sleep(Number(options.time) * 1000);
  const [after, last] = [processes(), await engine.cauldron.machine()];
  const time = (performance.now() - since) / 1000;
  const used = [...after].map(([process, value]) => [process, (100 * (value - (before.get(process) ?? value))) / time] as const).filter(([, part]) => part >= 0.5);
  const parts = used.toSorted((a, b) => b[1] - a[1]).map(([process, part]) => `${process.split(' ')[0]} ${part.toFixed(0)}%`);
  const own = last.containers.map(({ id, cpu }) => [id, (cpu - (first.containers.find((it) => it.id === id)?.cpu ?? 0)) / time / 10] as const);
  const list = await engine.docker.containers.list({ all: true });
  const nameOf = (id: string) => list.find(({ Id }) => Id === id)?.Names?.[0]?.slice(1);
  console.log(`${title.padEnd(10)} ${parts.join(', ')}`);
  console.log(`           itself: ${own.reduce((sum, [, part]) => sum + part, 0).toFixed(1)}% (${own.toSorted((a, b) => b[1] - a[1]).slice(0, 6).map(([id, part]) => `${nameOf(id)} ${part.toFixed(1)}`).join(', ')}), ${last.processes.length} processes, not running: ${list.filter(({ State }) => State !== 'running').map(({ Names }) => Names![0]).join(' ') || 'none'}`);
}

await sleep(15_000);
await measure('nothing');
for (const name of names) {
  try {
    await start(engine, name, ALL[name]);
  } catch (error) {
    console.log(`${name}: ${String(error).slice(0, 200)}`);
    continue;
  }
  if (options.together && name !== names.at(-1)) continue;
  await sleep(Number(options.rest) * 1000);
  await measure(`+ ${name}`);
}
for (let minute = 1; minute <= Number(options.minutes); minute++) {
  await sleep(60_000 - Number(options.time) * 1000);
  await measure(`${minute} min`);
}
if (options.trace) {
  const categories = ['__metadata', 'v8', 'v8.wasm', 'devtools.timeline', 'toplevel', 'blink', 'disabled-by-default-v8.gc', 'disabled-by-default-v8.compile', 'disabled-by-default-v8.wasm.detailed'];
  await page.tracing.start({ path: options.trace, categories });
  await sleep(5000);
  await page.tracing.stop();
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(0);
