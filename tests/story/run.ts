// Plays a story in Chrome, step by step, as somebody who has just opened the page. It says which steps
// work, how long they take, how much memory the page needs, and takes a picture after each one.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/run.ts               a working day, with the page in editor/dist/web
//   node tests/story/run.ts community     Gitea and PostgreSQL from Docker Awesome Compose
//   node tests/story/run.ts rewind        the same project with a required Rewind and row restoration
//   node tests/story/run.ts agent         Claude Code in a terminal, see agent.ts
//   node tests/story/run.ts containers    Claude Code changes containers, if they allow it, with the same image
//   node tests/story/run.ts long          a long session with Claude Code, with the same image
//   node tests/story/run.ts editing       Claude Code and the editor know of each other, with the same image
//   node tests/story/run.ts marks         Claude Code points at lines, with the same image
//   node tests/story/run.ts panel         Claude Code in its own panel, with the same image
//   node tests/story/run.ts socket        Docker's socket, if a person wants to be asked
//   node tests/story/run.ts typing        whether keys wait while Go compiles
//   node tests/story/run.ts --out FOLDER  puts the pictures and story.json there
//   node tests/story/run.ts --page FOLDER another build of the page
//   node tests/story/run.ts --until test  stops after a step, by its name or number
//   node tests/story/run.ts --film        makes a video of it, story.mp4, which needs ffmpeg
//   HEADED=1 node tests/story/run.ts      shows the window
//
// `workaround` means that the app went on, but not in the way that the story tells. The text says how.
// After a step that has failed, the folder also has the logs of all containers, and what their threads do.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { finish } from '../../tools/finish.ts';
import { cacheFolder, testsFolder } from '../src/paths.ts';
import { openPage } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { engineOf } from './containers.ts';
import { agent } from './agent.ts';
import { containers } from './agent-containers.ts';
import { community, rewind } from './community.ts';
import { day } from './day.ts';
import { editing } from './editing.ts';
import { keepEvidence } from './evidence.ts';
import { Film } from './film.ts';
import { long } from './long.ts';
import { marks } from './marks.ts';
import { memoryOf, type Memory } from './memory.ts';
import { panel } from './panel.ts';
import { GIT_HOST } from './repository.ts';
import { Person } from './person.ts';
import { socket } from './socket.ts';
import { typing } from './typing.ts';
import { NotThereYet, type Editor, type Step, type Story } from './story.ts';

type Result = 'ok' | 'workaround' | 'failed' | 'not there yet' | 'not tried';

interface Played {
  number: number;
  name: string;
  title: string;
  result: Result;
  /** What the step has seen, or what was wrong. */
  text: string;
  ms?: number;
  /** After the step. */
  memory?: Memory;
  /** What everything on Cauldron's disk needs after the step, in MB. */
  space?: number;
}

const stories: Record<string, Step[]> = { agent, community, containers, day, editing, long, marks, panel, rewind, socket, typing };
const { values: options, positionals: [name = 'day'] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, page: { type: 'string' }, until: { type: 'string' }, film: { type: 'boolean', default: false } } });
const steps = stories[name];
if (!steps) throw new Error(`There is no story "${name}", only ${Object.keys(stories).join(' and ')}`);
const last = options.until === undefined ? steps.length : steps.findIndex(({ name }) => name === options.until) + 1 || Number(options.until);
if (!(last > 0)) throw new Error(`There is no step "${options.until}", only ${steps.map(({ name }) => name).join(', ')}`);
const git = (...args: string[]): string => execFileSync('git', args, { cwd: testsFolder, encoding: 'utf8' }).trim();
const started = new Date();
const out = options.out ?? join(cacheFolder, 'story', started.toISOString().slice(0, 16).replaceAll(':', ''));
mkdirSync(out, { recursive: true });
console.log(`${started.toLocaleString('sv')}, ${git('log', '-1', '--format=%h %s')}, load ${loadavg()[0]?.toFixed(0)}\n${out}\n`);

/** In a film, everything has to be large enough to read it, and sharp. */
const viewport = { width: 1280, height: 800 };
const SCALE = 2;
/** What the page prints, and what goes wrong in it, with the time. */
writeFileSync(join(out, 'page.log'), '');
const note = (text: string) => appendFileSync(join(out, 'page.log'), `${new Date().toTimeString().slice(0, 8)}  ${text}\n`);
const film = options.film ? new Film(join(out, 'film'), { width: viewport.width * SCALE, height: viewport.height * SCALE }) : undefined;
const story: Story = {
  start: performance.now(),
  detours: [],
  times: {},
  open: ({ bridge = true } = {}) =>
    openPage({
      address: '',
      // The Git server of the story is on this PC, too.
      server: { ...(bridge && { bridge: builtBridge() }), allow: ['127.0.0.1'], ...(story.repository && { gitServers: { [GIT_HOST]: story.repository.origin } }) },
      ...(options.page && { folder: options.page }),
      args: film && [`--force-device-scale-factor=${SCALE}`],
      async prepare(page) {
        page.on('console', (message) => note(`${message.type()}: ${message.text()}`));
        page.on('pageerror', (error) => note(`uncaught: ${error instanceof Error ? error.stack : error}`));
        page.on('requestfailed', (request) => note(`request failed: ${request.url()} ${request.failure()?.errorText}`));
        // Films have the pixels of the real screen. 0 stands for that.
        if (film) await page.setViewport({ ...viewport, deviceScaleFactor: 0 });
        story.person = new Person(page, film !== undefined);
        await film?.follow(page);
      },
    }),
};
const played: Played[] = [];

for (const [index, { name, title, needs = [], optional, seconds = 60, play }] of steps.entries()) {
  const step: Played = { number: index + 1, name, title, result: 'not tried', text: '' };
  if (index >= last) break;
  played.push(step);
  const missing = needs.find((need) => !['ok', 'workaround'].includes(played.find((other) => other.name === need)?.result ?? ''));
  if (missing) {
    step.text = `needs "${missing}"`;
  } else {
    const before = performance.now();
    story.detours = [];
    try {
      await story.person?.say(title.replaceAll('`', ''));
      step.text = (await within(seconds, play(story))) ?? '';
      step.result = story.detours.length ? 'workaround' : 'ok';
    } catch (error) {
      step.result = optional && error instanceof NotThereYet ? 'not there yet' : 'failed';
      step.text = (error as Error).message;
    }
    step.text = [step.text, ...story.detours].filter(Boolean).join('. ');
    step.ms = Math.round(performance.now() - before);
    await story.editor?.screenshot(join(out, `${step.number}-${name}.png`)).catch(() => {});
    if (story.editor) await look(story.editor, step).catch((error) => note(`after step ${step.number}: ${error}`));
  }
  console.log(line(step));
  // After each step, because a test that takes too much time or memory is ended at once.
  writeFileSync(join(out, 'story.json'), JSON.stringify({ started, commit: git('rev-parse', 'HEAD'), load: loadavg()[0], played, times: story.times }, null, 2));
}

console.log('\nTimes since the page was opened:');
for (const [what, ms] of Object.entries(story.times)) console.log(`  ${what.padEnd(34)} ${(ms / 1000).toFixed(1)} s`);
await film?.finish(join(out, 'story.mp4'));
await story.editor?.close();
story.repository?.close();
await finish(played.some(({ result }) => result === 'failed' || result === 'not tried') ? 1 : 0);

/** Measures the memory after a step, and keeps the state of everything if the step has failed. */
async function look({ page, browser, screenshot }: Editor, step: Played): Promise<void> {
  const engine = (story.engine ??= await within(30, engineOf(page)));
  step.memory = await within(30, memoryOf(browser, engine.connection)).catch(() => undefined);
  // The live numbers can be 10 seconds old, and these are from now.
  step.space = await within(30, engine.cauldron.kept()).then(({ used }) => (used ? Math.round(used / 1e6) : undefined), () => undefined);
  if (step.result !== 'failed') return;
  const folder = join(out, `${step.number}-${step.name}`);
  await within(120, keepEvidence(engine, folder));
  await screenshot(join(folder, 'later.png'));
}

function line({ number, title, result, ms, text, memory, space }: Played): string {
  const time = ms === undefined ? '' : `${(ms / 1000).toFixed(1)} s`;
  const size = [memory && `${memory.page} MB, containers ${memory.containers} MB`, space && `disk ${space} MB`].filter(Boolean).join(', ');
  return `${String(number).padStart(2)}  ${result.padEnd(14)}${title.padEnd(58)}${time.padStart(8)}  ${size}${text ? `\n    ${text.replaceAll('\n', '\n    ')}` : ''}`;
}

function within<T>(seconds: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`This step did not end within ${seconds} s`)), seconds * 1000);
  });
  return Promise.race([work, tooLate]).finally(() => clearTimeout(timer));
}
