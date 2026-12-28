// Cauldron in a tab in the background, for long. Do its containers go on, and do their ports answer?
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=4000 --time=4000 node tests/story/background.ts [MINUTES]
//
// First another tab is in front for that long. Chrome slows down the timers of a hidden page at once, and much more
// after five minutes, so fewer than ten say little. Then Chrome freezes the page for a minute, as it may do to save
// memory. The containers go on, but their ports cannot answer until the page does again.
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { begin, engineOf, run, start } from './containers.ts';

const minutes = Number(process.argv[2] ?? 30);
const FROZEN = 60;
const say = (text: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${text}`);

const free = createServer().listen(0, '127.0.0.1');
await once(free, 'listening');
const { port } = free.address() as AddressInfo;
free.close();
const editor = await openPage({ address: '', throttles: true, server: { bridge: builtBridge() } });
const problems: string[] = [];
try {
  const engine = await engineOf(editor.page);
  await start(engine, 'clock', {
    Image: 'nginx:alpine-slim',
    ExposedPorts: { '80/tcp': {} },
    HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: `${port}` }] } },
  });
  // It says when it has run. A gap means that the container stood still.
  await begin(engine, 'clock', 'while :; do date +%s >> /ticks; sleep 1; done');

  /** Asks the port every five seconds. */
  const watch = async (seconds: number) => {
    const times: number[] = [];
    let failed = 0;
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(5000)) {
      const began = performance.now();
      const ok = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) }).then(async (answer) => (await answer.text(), answer.ok), () => false);
      if (ok) times.push(performance.now() - began);
      else failed++;
    }
    times.sort((a, b) => a - b);
    const text = `${times.length} answers, ${failed} failures, ${times[times.length >> 1]?.toFixed(0)} ms, at most ${times.at(-1)?.toFixed(0)} ms`;
    return { failed, text };
  };
  /** The longest time in which the container did not run, in seconds. */
  const longestGap = async () => {
    const ticks = (await run(engine, 'clock', 'cat /ticks; : > /ticks')).trim().split('\n').map(Number);
    return Math.max(...ticks.slice(1).map((tick, index) => tick - ticks[index]!));
  };

  await sleep(5000);
  say(`in front: ${(await watch(20)).text}, longest gap ${await longestGap()} s`);

  const other = await editor.browser.newPage();
  await other.bringToFront();
  const state = await editor.page.evaluate(() => document.visibilityState);
  if (state !== 'hidden') throw new Error(`The page should be hidden, and is ${state}`);
  const hidden = await watch(minutes * 60);
  const gap = await longestGap();
  say(`hidden for ${minutes} minutes: ${hidden.text}, longest gap ${gap} s`);
  if (hidden.failed) problems.push(`${hidden.failed} requests failed while the page was hidden`);
  if (gap > 10) problems.push(`the container stood still for ${gap} s while the page was hidden`);

  const session = await editor.page.createCDPSession();
  await session.send('Page.setWebLifecycleState', { state: 'frozen' });
  say(`frozen for ${FROZEN} s: ${(await watch(FROZEN)).text}`);
  await session.send('Page.setWebLifecycleState', { state: 'active' });
  await sleep(5000);
  const after = await watch(30);
  say(`after that: ${after.text}, longest gap ${await longestGap()} s`);
  if (after.failed) problems.push(`${after.failed} requests failed after the page had been frozen`);

  await editor.page.bringToFront();
  const back = await watch(20);
  say(`in front again: ${back.text}`);
  if (back.failed) problems.push(`${back.failed} requests failed in front again`);
} finally {
  await editor.close();
}
for (const problem of problems) console.error(problem);
process.exit(problems.length ? 1 : 0);
