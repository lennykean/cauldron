// Somebody types while the engine is busy: Go compiles its whole standard library. This only says how long keys
// wait, because that depends on what else this PC does. Compare the two steps with each other. What a shell starts
// behind an `&` has a lower priority in zsh, and its browser waits much longer.
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { sleep, until } from '../../editor/tests/harness.mjs';
import { begin, engineOf, run, start, type Engine } from './containers.ts';
import { since, type Step } from './story.ts';

const CONTAINER = 'go';
const SECONDS = 40;

const SERVER = `package main

import ("fmt"; "net/http")

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, "hello") })
	http.ListenAndServe(":8080", nil)
}
`;

export const typing: Step[] = [
  {
    name: 'project',
    title: 'They have a small server in Go, and a file is open',
    seconds: 200,
    async play(story) {
      story.editor = await story.open();
      story.engine = await engineOf(story.editor.page);
      await start(story.engine, CONTAINER, { Image: 'golang:alpine', Cmd: ['sleep', 'infinity'], HostConfig: { NetworkMode: 'none' } });
      await run(story.engine, CONTAINER, `mkdir /app; cd /app; go mod init app 2>/dev/null; cat >main.go <<'END'\n${SERVER}\nEND`);
      await story.editor.command('workbench.action.files.newUntitledFile');
      await until('the new file', () => story.editor!.page.$('.monaco-editor.focused'));
      await watch(story.editor.page);
      return 'ready';
    },
  },
  { name: 'quiet', title: 'They type while nothing else happens', needs: ['project'], play: ({ editor, engine }) => type(editor!.page, engine!, 10) },
  {
    name: 'busy',
    title: 'They type while Go compiles',
    needs: ['project'],
    seconds: 900,
    async play({ editor, engine }) {
      const before = performance.now();
      const program = await begin(engine!, CONTAINER, 'cd /app; go build -o server . 2>&1 && echo built');
      await sleep(3000);
      const seen = await type(editor!.page, engine!, SECONDS);
      const isOver = await Promise.race([program.ended.then(() => true), sleep(0).then(() => false)]);
      if (isOver) throw new Error(`Go was not busy for long enough: ${program.output}`);
      await program.ended;
      if (!program.output.endsWith('built\n')) throw new Error(program.output);
      return `${seen}. It was compiled after ${since(before)}`;
    },
  },
];

interface Seen {
  /** From each key to the next picture, in milliseconds, as the browser says it. */
  keys: number[];
  /** Tasks of the page that took longer than 50 ms. */
  tasks: number[];
}

/** Lets the page note how long keys wait. */
async function watch(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: Seen = { keys: [], tasks: [] };
    Object.assign(globalThis, { seen });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (entry.name === 'keydown') seen.keys.push(entry.duration);
    }).observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit);
    new PerformanceObserver((list) => seen.tasks.push(...list.getEntries().map((entry) => entry.duration))).observe({ type: 'longtask' });
  });
}

/** Types for some seconds, and says how long the keys took, and how long the engine takes for an answer. */
async function type(page: Page, { docker }: Engine, seconds: number): Promise<string> {
  await page.evaluate(() => Object.assign((globalThis as unknown as { seen: Seen }).seen, { keys: [], tasks: [] }));
  const end = performance.now() + seconds * 1000;
  const [sent, answers]: [number[], number[]] = [[], []];
  let isTyping = true;
  const asking = (async () => {
    while (isTyping) {
      const before = performance.now();
      await docker.ping();
      answers.push(performance.now() - before);
      await sleep(500);
    }
  })();
  for (let count = 0; performance.now() < end; count++) {
    const before = performance.now();
    await page.keyboard.press(count % 40 === 39 ? 'Enter' : (['a', 'b', 'c', 'Space'] as const)[count % 4]!);
    sent.push(performance.now() - before);
    await sleep(100);
  }
  isTyping = false;
  await asking;
  await sleep(500);
  const { keys, tasks } = await page.evaluate(() => (globalThis as unknown as { seen: Seen }).seen);
  return `${sent.length} keys, until the page has taken them: ${spread(sent)}; ${keys.length} of them slower than 16 ms until the picture: ${spread(keys)}. ${tasks.length} long tasks: ${spread(tasks)}. Answers of the engine: ${spread(answers)}`;
}

function spread(times: number[]): string {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (part: number) => (sorted[Math.min(sorted.length - 1, Math.floor(part * sorted.length))] ?? 0).toFixed(0);
  return `usually ${at(0.5)}, 95% ${at(0.95)}, at most ${at(1)} ms`;
}
