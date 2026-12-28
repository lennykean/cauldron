// What does a page do that gives no answer? Asks from outside, through the browser, because the page itself cannot say it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { sleep, type openPage } from '../../editor/tests/harness.mjs';

type Page = Awaited<ReturnType<typeof openPage>>['page'];
type Browser = ReturnType<Page['browser']>;
type CDPSession = Awaited<ReturnType<Page['createCDPSession']>>;

interface Target { targetId: string; type: string; url: string }
interface Frame { functionName: string; url: string; location: { lineNumber: number; columnNumber?: number } }

const NO_ANSWER = 'no answer';
/** Threads of the page itself. The rest are workers. */
const PAGES = new Set(['page', 'iframe', 'webview']);

/** Nothing here may wait for ever, since that is what it looks into. */
const within = <T>(ms: number, work: Promise<T>): Promise<T | typeof NO_ANSWER> =>
  Promise.race([work.catch((error) => `${error}` as never), sleep(ms).then(() => NO_ANSWER as typeof NO_ANSWER)]);

/**
 * The stacks of all pages and workers, `times` times and 1 s apart, and what the processes of the browser have of the
 * memory that they may take.
 *
 * `Debugger.pause` also stops a script in a loop, but in a page only if somebody has looked at it since before that. So
 * this needs what `watch` gave. A thread that gives no answer at all waits in a call: a worker mostly in `Atomics.wait`,
 * which is normal, but a page may not wait there. It is in a call of the browser itself then.
 */
export async function standstill(browser: Browser, watched?: CDPSession, times = 3): Promise<string> {
  // Linux writes the memory of a process that has crashed to a file or a program first. The browser only hears of the crash
  // after that, so with many GB the page looks as if it stood still.
  const dumps = processesOf(browser).filter((pid) => /^CoreDumping:\s*1/m.test(read(`/proc/${pid}/status`)));
  const lines = [
    `== crashed, and Linux still writes their memory: ${dumps.join(', ') || 'none'} (to ${read('/proc/sys/kernel/core_pattern').trim() || '?'})`,
    '== memory of the processes', ...memoryOf(browser),
    '== what the largest page has', ...partsOf(browser),
  ];
  const root = await browser.target().createCDPSession();
  const threads = await threadsOf(root);
  if (watched) threads.unshift({ target: { targetId: '', type: 'page', url: '(watched since the start)' }, session: watched });
  lines.push(`== ${threads.length} pages and workers`);
  for (let time = 1; time <= times; time++) {
    lines.push(`== stacks, ${time} of ${times}`, ...same(await Promise.all(threads.map(async ({ target, session }) => `${nameOf(target)}\n${await stackOf(session)}`))));
    await sleep(1000);
  }
  lines.push('== threads that ran in one second', ...(await busyThreads(browser)));
  return lines.join('\n');
}

/** To be called while the page still answers. Its debugger stays on from then, also when the page goes elsewhere. */
export async function watch(page: Page): Promise<CDPSession> {
  const session = await page.createCDPSession();
  await session.send('Debugger.enable');
  return session;
}

/** For Linux: what a process has of the memory for data, and the most that it may have. When that is full, no wasm memory can grow. */
export function memoryOf(browser: Browser): string[] {
  return processesOf(browser).flatMap((pid) => {
    const status = read(`/proc/${pid}/status`);
    const data = Number(/^VmData:\s*(\d+)/m.exec(status)?.[1] ?? 0) / 2 ** 20;
    const rss = Number(/^VmRSS:\s*(\d+)/m.exec(status)?.[1] ?? 0) / 2 ** 20;
    const limit = /^Max data size\s+(\S+)/m.exec(read(`/proc/${pid}/limits`))?.[1] ?? '?';
    const kind = /--type=(\S+)/.exec(read(`/proc/${pid}/cmdline`).replaceAll('\0', ' '))?.[1] ?? 'browser';
    return data ? [`${pid} ${kind}: ${data.toFixed(2)} GB of ${Number(limit) ? `${(Number(limit) / 2 ** 30).toFixed(2)} GB` : limit}, ${rss.toFixed(2)} GB in RAM`] : [];
  });
}

/** For Linux: the writable memory of the page that has most of it, by the size of its parts. A few large ones that nobody uses are buffers. */
export function partsOf(browser: Browser): string[] {
  const size = (pid: number) => Number(/^VmData:\s*(\d+)/m.exec(read(`/proc/${pid}/status`))?.[1] ?? 0);
  const pages = processesOf(browser).filter((pid) => read(`/proc/${pid}/cmdline`).includes('--type=renderer')).sort((a, b) => size(b) - size(a));
  const parts = new Map<string, { count: number; size: number; used: number }>();
  for (const text of read(`/proc/${pages[0]}/smaps`).split(/^(?=[0-9a-f]+-[0-9a-f]+ )/m)) {
    const flags = /^VmFlags:.*$/m.exec(text)?.[0] ?? '';
    if (!/ wr\b/.test(flags) || / sh\b/.test(flags)) continue;
    const megabytes = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(text)?.[1] ?? 0) / 1024;
    const own = megabytes('Size');
    const kind = own < 16 ? 'below 16 MB' : `${Math.round(own)} MB`;
    const part = parts.get(kind) ?? { count: 0, size: 0, used: 0 };
    parts.set(kind, { count: part.count + 1, size: part.size + own, used: part.used + megabytes('Rss') });
  }
  return [...parts].sort(([, a], [, b]) => b.size - a.size).slice(0, 8).map(([kind, { count, size, used }]) => `  ${count} x ${kind}: ${Math.round(size)} MB, used ${Math.round(used)} MB`);
}

async function threadsOf(root: CDPSession): Promise<{ target: Target; session: CDPSession }[]> {
  const threads = new Map<string, { target: Target; session: CDPSession }>();
  const asked: Promise<unknown>[] = [];
  const add = (target: Target, id: string) => {
    const session = root.connection()?.session(id);
    if (!session || threads.has(target.targetId)) return;
    threads.set(target.targetId, { target, session });
    // Workers belong to the page or the worker that has started them, and only show up there.
    session.on('Target.attachedToTarget', ({ targetInfo, sessionId }) => add(targetInfo, sessionId));
    asked.push(within(5000, session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })));
  };
  const { targetInfos } = await root.send('Target.getTargets');
  for (const target of targetInfos.filter(({ type }) => PAGES.has(type) || type.endsWith('worker'))) {
    const answer = await within(5000, root.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
    if (typeof answer === 'object') add(target, answer.sessionId);
  }
  // Each answer can bring more of them.
  for (let done = 0; done < asked.length; ) {
    done = asked.length;
    await Promise.all(asked);
    await sleep(300);
  }
  return [...threads.values()];
}

async function stackOf(session: CDPSession): Promise<string> {
  if (typeof (await within(1500, session.send('Runtime.evaluate', { expression: '1' }))) === 'object') return '    it answers, so nothing runs in it for long';
  const paused = new Promise<string>((resolve) => session.once('Debugger.paused', ({ callFrames }) => resolve(callFrames.slice(0, 15).map(lineOf).join('\n'))));
  // Not one after the other: a page in a loop only takes the second.
  void session.send('Debugger.enable').catch(() => {});
  void session.send('Debugger.pause').catch(() => {});
  const stack = await within(4000, paused);
  // Otherwise a thread that wakes up later would stop there.
  void session.send('Debugger.resume').catch(() => {});
  return stack === NO_ANSWER ? `    ${NO_ANSWER}` : stack;
}

const lineOf = ({ functionName, url, location }: Frame) => `    ${functionName || '(no name)'} ${url.slice(-90)}:${location.lineNumber + 1}:${(location.columnNumber ?? 0) + 1}`;
const nameOf = ({ type, url }: Target) => `${type} ${url.slice(0, 110)}`;

/** Pages first, and a hundred workers that do the same as one line with their number. */
function same(stacks: string[]): string[] {
  const counts = new Map<string, number>();
  for (const stack of stacks) counts.set(stack, (counts.get(stack) ?? 0) + 1);
  const isPage = (stack: string) => PAGES.has(stack.split(' ', 1)[0]!);
  return [...counts].sort(([a], [b]) => Number(isPage(b)) - Number(isPage(a))).map(([stack, count]) => `${count > 1 ? `${count} times ` : ''}${stack}`);
}

/** Also of those that give no answer: whether they run, and in which call of the system they wait. */
async function busyThreads(browser: Browser): Promise<string[]> {
  const look = () => new Map(processesOf(browser).flatMap((pid) => list(`/proc/${pid}/task`).map((tid) => {
    const [, name = '?', rest = ''] = /\((.*)\) (.*)/s.exec(read(`/proc/${pid}/task/${tid}/stat`)) ?? [];
    const fields = rest.split(' ');
    return [`${pid}/${tid}`, { name, state: fields[0], ticks: Number(fields[11]) + Number(fields[12]), isMain: tid === `${pid}` }] as const;
  })));
  const before = look();
  await sleep(1000);
  return [...look()]
    .map(([id, now]) => ({ id, ...now, ran: now.ticks - (before.get(id)?.ticks ?? now.ticks) }))
    .filter(({ ran, isMain }) => ran > 5 || isMain)
    .sort((a, b) => b.ran - a.ran)
    .slice(0, 30)
    .map(({ id, name, state, ran }) => `${id} ${name}: ${ran} % of a core, ${state}, ${read(`/proc/${id.replace('/', '/task/')}/wchan`) || '?'}`);
}

/** The browser and all that it has started. Empty where there is no /proc, as on a Mac. */
function processesOf(browser: Browser): number[] {
  const first = browser.process()?.pid;
  if (!first || !existsSync('/proc/self/status')) return [];
  const parents = new Map(list('/proc').filter((name) => /^\d+$/.test(name)).map((pid) => [Number(pid), Number(/^PPid:\s*(\d+)/m.exec(read(`/proc/${pid}/status`))?.[1])]));
  const all = [first];
  for (const pid of all) all.push(...[...parents].filter(([, parent]) => parent === pid).map(([child]) => child));
  return all;
}

/** Processes end while this looks at them. */
function read(path: string): string {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}
function list(path: string): string[] {
  try { return readdirSync(path); } catch { return []; }
}
