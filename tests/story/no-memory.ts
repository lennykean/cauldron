// The browser gives the tab no wasm memory for a while, as after a page that it has not tidied up yet. Programs wait and
// the row says why. If it lasts, they end, and no other container starts. If the page cannot start, it says what helps.
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=170 node tests/story/no-memory.ts [--page FOLDER] [--out FOLDER]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, start } from './containers.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({
  options: { page: { type: 'string' }, out: { type: 'string', default: join(cacheFolder, 'story', 'no-memory') } },
});
mkdirSync(options.out, { recursive: true });
const Image = 'alpine:3.20.5';
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
const { page } = editor;
const problems: string[] = [];
const check = (isRight: boolean, text: string) => {
  say(`${isRight ? 'right' : 'WRONG'}: ${text}`);
  if (!isRight) problems.push(text);
};

/** Runs in the page, and takes all memories that the browser still gives, for so many ms. */
function takeAll(time: number): Promise<void> {
  const source = `
    const all = [];
    const take = () => { try { for (;;) all.push(new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true })); } catch {} };
    take();
    postMessage(all.length);
    const again = setInterval(take, 5);
    setTimeout(() => {
      clearInterval(again);
      all.length = 0;
      try { Array.from({ length: 4 }, () => new ArrayBuffer(2 ** 30)); } catch {}
      postMessage('given back');
    }, ${time});`;
  const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const { promise, resolve } = Promise.withResolvers<void>();
  Object.assign(window, { taker: worker, givenBack: promise });
  return new Promise((taken) => (worker.onmessage = ({ data }) => (data === 'given back' ? resolve() : taken())));
}

try {
  let engine = await engineOf(page);
  await start(engine, 'old', { Image, Cmd: ['sleep', '1000'] });
  const list = await viewOf(page, 'containers');
  const row = (name: string) =>
    list.$$eval('[role=row]', (all, name) => all.map((it) => (it as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
  /** What the row of each container has said about the browser. */
  const shown = new Map<string, Set<string>>();
  /** Runs a command in a new container, and returns how it ended, what it said, and what its row has shown. */
  const run = async (name: string) => {
    const since = performance.now();
    const seen = new Set<string>();
    shown.set(name, seen);
    const ended = start(engine, name, { Image, Cmd: ['echo', 'done'] }).then(() => engine.docker.containers.wait(name));
    // The loop hears of a failure a little later.
    ended.catch(() => {});
    for (let isOver = false; !isOver; isOver = await Promise.race([ended.then(() => true), sleep(200).then(() => false)])) {
      const text = await row(name);
      if (/the browser/.test(text) && !seen.size) await page.screenshot({ path: join(options.out, `${name}.png`) });
      if (/the browser/.test(text)) seen.add(text);
    }
    let logs = '';
    for await (const { data } of await engine.docker.containers.logs(name)) logs += new TextDecoder().decode(data);
    const { StatusCode: code } = await ended;
    const time = performance.now() - since;
    say(`${name}: ${code} after ${Math.round(time)} ms, ${JSON.stringify(logs)}, ${JSON.stringify([...seen])}`);
    return { code, logs, seen: [...seen].join(), time };
  };

  await page.evaluate(takeAll, 5000);
  const late = await run('late');
  check(late.code === 0 && late.logs === 'done\n', 'a program waits until there is memory again');
  check(/the browser is still tidying up/.test(late.seen), 'its row says what it waits for');

  // Until then, containers have spare memories, and give them to others.
  await sleep(22_000);
  await page.evaluate(takeAll, 32_000);
  const never = await run('never');
  check(never.code === 127 && never.logs.endsWith('the browser gives this tab no more memory\n'), 'if there is none, it ends and says why');
  const since = performance.now();
  const refused = await run('next').then(() => '', ({ message }: Error) => message);
  check(/The browser gives this tab no more memory\./.test(refused) && performance.now() - since < 8000, `the next container does not start: ${refused}`);
  check(/the browser is still tidying up/.test([...shown.get('next')!].join()), 'its row says what it waited for');
  const { State } = await engine.docker.containers.inspect('old');
  check(State.Status === 'running', 'the others go on');
  await page.evaluate(() => (window as unknown as { givenBack: Promise<void> }).givenBack);
  check((await run('after')).code === 0, 'when there is memory again, programs start again');

  // The page loads its files again if a start fails, and that must not be necessary.
  await page.evaluate(() => sessionStorage.setItem('loaded files again', String(Date.now())));
  const { identifier } = await page.evaluateOnNewDocument(`if (top === self) (${takeAll})(5000);`);
  await page.reload();
  const loaded = performance.now();
  engine = await engineOf(page);
  await until('the engine to answer', async () => (await engine.docker.containers.list({ all: true })).length > 0, 20_000);
  say(`the engine answers ${Math.round(performance.now() - loaded)} ms after the load`);
  await start(engine, 'reloaded', { Image, Cmd: ['true'] });
  check((await engine.docker.containers.wait('reloaded')).StatusCode === 0, 'the page starts when there is memory again');
  await page.removeScriptToEvaluateOnNewDocument(identifier);

  await page.evaluateOnNewDocument(`if (top === self) (${takeAll})(60_000);`);
  await page.reload();
  await until('the page to say what is wrong', async () => /Cauldron cannot start/.test(await page.evaluate(() => document.body.innerText)), 45_000);
  const said = await page.evaluate(() => document.body.innerText.slice(0, 300));
  say(JSON.stringify(said));
  await page.screenshot({ path: join(options.out, 'start.png') });
  check(/Close the tab/.test(said) && !/kernel broke| at /.test(said), 'if there is none, the page says what helps');
} catch (error) {
  problems.push(`${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
say(problems.length ? `FAILED:\n${problems.join('\n')}` : 'everything is right');
process.exit(problems.length ? 1 : 0);
