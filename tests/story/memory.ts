// How much memory Cauldron needs: the process of the page, as the Mac's Activity Monitor shows it, and
// what the containers in it use themselves.
import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { promisify } from 'node:util';
import type { Browser } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { DockerClient, type Connection } from '../../extension/api-client/src/index.ts';

export interface Memory {
  /** The page with all its workers, in megabytes. The engine and all programs run in it. 0 if the Mac does not say. */
  page: number;
  /** What `docker stats` says about all containers together, in megabytes. */
  containers: number;
  /** For example `shop-db-1 162`. */
  each: string[];
}

export async function memoryOf(browser: Browser, engine: Connection): Promise<Memory> {
  const { containers } = new DockerClient(engine);
  const running = await containers.list();
  const each = await Promise.all(
    running.map(async ({ Id, Names }) => {
      for await (const { memory_stats: memory } of await containers.stats(Id)) {
        return { name: Names?.[0]?.slice(1) ?? Id.slice(0, 12), used: (memory.usage ?? 0) / 1e6 };
      }
      return { name: Id.slice(0, 12), used: 0 };
    }),
  );
  each.sort((a, b) => b.used - a.used);
  return {
    page: Math.max(0, ...(await Promise.all((await renderers(browser)).map((process) => footprint(process))))),
    containers: Math.round(each.reduce((sum, { used }) => sum + used, 0)),
    each: each.map(({ name, used }) => `${name} ${used.toFixed(0)}`),
  };
}

/** The processes with pages. The one with the engine is by far the largest. */
async function renderers(browser: Browser): Promise<number[]> {
  const session = await browser.target().createCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  return processInfo.filter(({ type }) => type === 'renderer').map(({ id }) => id);
}

/** Now and then, `footprint` hangs on a Mac for minutes or hours, whatever it is asked for. Then nobody waits long for it. */
let hangs = false;

/**
 * In megabytes. 0 if the process has just ended, or if nobody says it within some seconds. On a Mac, `ps` would leave out
 * what is compressed or on the disk.
 *
 * The program that asks is often the server of the page, too, and the page reaches its published ports and the socket
 * for `docker` through it. So it must never stop to wait: the issue tracker did, and
 * Cauldron seemed to hang.
 */
export async function footprint(process: number, seconds = hangs ? 2 : 20): Promise<number> {
  const run = async (command: string, ...args: string[]) =>
    (await promisify(execFile)(command, args, { encoding: 'utf8', timeout: seconds * 1000, killSignal: 'SIGKILL' })).stdout;
  try {
    if (platform() !== 'darwin') return Math.round(Number(await run('ps', '-o', 'rss=', '-p', `${process}`)) / 1000);
    const [, amount, unit] = /phys_footprint: ([\d.]+) (KB|MB|GB)/.exec(await run('footprint', '-p', `${process}`)) ?? [];
    hangs = false;
    return Math.round(Number(amount) * { KB: 0.001, MB: 1, GB: 1000 }[unit as 'KB' | 'MB' | 'GB']) || 0;
  } catch (error) {
    hangs = (error as { killed?: boolean }).killed === true;
    return 0;
  }
}
