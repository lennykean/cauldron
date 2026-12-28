// Many worktrees run tests at the same time, on one PC and one VM. Without a limit for all of
// them together, everything becomes so slow that tests fail for no other reason.
//
// Each slot is a file in `.cache/tests/slots` with the number of the process that has it. Whoever waits
// has a file there too. Its name begins with the time, because otherwise a run that gives its slot back
// and takes it again at once would always be faster than the others.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheFolder } from './paths.ts';

/** How many may run at the same time: containers in the VM, compilers in the VM, and machines on this PC. */
const counts = { container: 3, compiler: 1, machine: 5 };
/** Long runs leave the last ones to short runs, so that nobody waits half an hour for a single test. */
const reserved = { container: 1, compiler: 0, machine: 2 };
type Kind = keyof typeof counts;
let isLong = false;
export const leaveRoomForOthers = (): void => void (isLong = true);

const folder = process.env.CAULDRON_SLOTS ?? join(cacheFolder, 'slots');
const mine = new Set<string>();
process.on('exit', () => {
  for (const path of mine) rmSync(path, { force: true });
});
let tickets = 0;
/** What the current work has already. */
const held = new AsyncLocalStorage<ReadonlySet<Kind>>();

/**
 * Waits for a free slot, and keeps it until the work is done. Work that asks for a slot of the same kind
 * again goes on with the one it has.
 */
export async function withSlot<T>(kind: Kind, work: () => Promise<T>): Promise<T> {
  const before = held.getStore() ?? new Set();
  if (before.has(kind)) return work();
  mkdirSync(folder, { recursive: true });
  const ticket = `waits-${kind}-${String(Date.now()).padStart(15, '0')}-${isLong ? 'long' : 'short'}-${process.pid}-${++tickets}`;
  const waiting = join(folder, ticket);
  mine.add(waiting);
  writeFileSync(waiting, `${process.pid}`);
  let path: string | undefined;
  while (!(path = freeFor(kind, ticket).find(take))) {
    // Not always the same time, or two that wait would always look together.
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
  }
  mine.add(path);
  give(waiting);
  try {
    return await held.run(new Set([...before, kind]), work);
  } finally {
    give(path);
  }
}

function give(path: string): void {
  mine.delete(path);
  rmSync(path, { force: true });
}

/** The slots that somebody with this ticket may take, if nobody has them: those that nobody else has waited for longer. */
function freeFor(kind: Kind, ticket: string): string[] {
  const before = readdirSync(folder)
    .filter((name) => name.startsWith(`waits-${kind}-`) && name < ticket && isAlive(join(folder, name)));
  const isForLongRuns = (index: number): boolean => index < counts[kind] - reserved[kind];
  const longFirst = before.some((name) => name.includes('-long-'));
  const shortFirst = before.some((name) => name.includes('-short-'));
  // From the end, because a short run should not take away what a long one could use.
  return Array.from({ length: counts[kind] }, (_, index) => index).reverse()
    .filter((index) => !shortFirst && (isForLongRuns(index) ? !longFirst : !ticket.includes('-long-')))
    .map((index) => join(folder, `${kind}-${index}`));
}

function take(path: string): boolean {
  try {
    writeFileSync(path, `${process.pid}`, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  isAlive(path);
  return false;
}

/** Does the process still run that has written this file? If not, the file goes away. */
function isAlive(path: string): boolean {
  try {
    const owner = Number(readFileSync(path, 'utf8'));
    // Empty for a moment, between creating and writing.
    if (!owner) return true;
    process.kill(owner, 0);
    return true;
  } catch (error) {
    // Without the file, there is nothing to clean up.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  // A runner that was killed has left it. Only one of us can move it away.
  try {
    renameSync(path, `${path}.${process.pid}`);
    rmSync(`${path}.${process.pid}`, { force: true });
  } catch {
    // Somebody else was faster.
  }
  return false;
}
