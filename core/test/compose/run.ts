/**
 * Runs the same commands with Docker Compose and with ours, each on a Docker of its own, and
 * compares all containers, networks and volumes after each command.
 *
 *     node test/compose/run.ts [--tests=FOLDER] [--examples=FOLDER...] [--only=TEXT] [--show=N] [--keep]
 *
 * `--tests` is the folder with Docker Compose's own tests, `internal/e2e` in its sources. Every
 * folder with a Compose file in `--examples` goes up and down. An image that nobody has here gets
 * replaced by a small one that only waits. `--keep` leaves the two Dockers there for the next time.
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { startDockers, stopDockers, type Docker } from './docker.ts';
import { PROJECT, readTests, type Scenario, type Step } from './go-tests.ts';
import { scenarios as ownScenarios } from './scenarios.ts';
import { difference, stateOf } from './state.ts';

const { values } = parseArgs({
  options: {
    ours: { type: 'string', default: 'target/debug/examples/compose' },
    theirs: { type: 'string', default: process.env.DOCKER_COMPOSE ?? '' },
    work: { type: 'string', default: '.work/compose-run' },
    tests: { type: 'string' },
    examples: { type: 'string', multiple: true, default: [] },
    only: { type: 'string', default: '' },
    show: { type: 'string', default: '40' },
    jobs: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '900' },
    output: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
  },
});

const DOCKERS = ['cauldron-compose-theirs', 'cauldron-compose-ours'];
/** How long the two states get to become the same. */
const SETTLE = 15_000;
/** What ours does not offer here, and `cauldron compose` does without wci or not at all. */
const ELSEWHERE = new Set(['attach', 'bridge', 'commit', 'cp', 'export', 'publish', 'stats', 'version']);
/** The example prints their answers as JSON, because tables are the business of `cauldron compose`. */
const TABLES = new Set(['config', 'events', 'images', 'ls', 'port', 'ps', 'top', 'volumes']);
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

const work = resolve(values.work);
const home = join(work, 'home');

interface Output {
  code: number | null;
  out: string;
  errors: string;
}

function write(folder: string, files: Record<string, string | null>): void {
  for (const [name, contents] of Object.entries(files)) {
    const path = join(folder, name);
    if (contents === null) {
      rmSync(path, { recursive: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
}

/** Lets a number of programs wait for each other. */
class Meeting {
  readonly #size: number;
  #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#size = size;
  }

  /** `act` happens once, when everybody is here. */
  arrive(act: () => void): Promise<void> {
    return new Promise((go) => {
      this.#waiting.push(go);
      if (this.#waiting.length < this.#size) return;
      act();
      for (const others of this.#waiting.splice(0)) others();
    });
  }
}

function run(program: string, args: string[], folder: string, env: Record<string, string>, step: Step, meeting = new Meeting(1)): Promise<Output> {
  const { input, changes = [], interruptAfter } = step;
  return new Promise((done, fail) => {
    const child = spawn(program, args, { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = { out: '', errors: '' };
    const limit = setTimeout(() => {
      output.errors += `\nIt took more than ${values.seconds} seconds.`;
      child.kill('SIGKILL');
    }, Number(values.seconds) * 1000);
    // What it has printed since the last change.
    let news = '';
    let isWaiting = false;
    let next = 0;
    const look = async () => {
      const text = changes[next]?.after ?? (next === changes.length ? interruptAfter : undefined);
      if (text === undefined || isWaiting || !news.includes(text)) return;
      const change = changes[next++];
      if (!change) return void child.kill('SIGINT');
      isWaiting = true;
      await meeting.arrive(() => write(folder, change.files));
      [isWaiting, news] = [false, ''];
    };
    const read = (key: 'out' | 'errors') => (text: string) => {
      output[key] += text;
      if (!isWaiting) news += text;
      void look();
    };
    child.stdout.setEncoding('utf8').on('data', read('out'));
    child.stderr.setEncoding('utf8').on('data', read('errors'));
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(limit);
      // The other one should not wait for this one.
      if (next < changes.length) void meeting.arrive(() => {});
      done({ code, ...output });
    });
    child.stdin.on('error', () => {}).end(input);
  });
}

/** The project's name in Docker Compose's rules, and short enough for a host name. */
const nameOf = (scenario: Scenario) => scenario.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(-40).replace(/^-/, '');

const results = { same: 0, different: 0, skipped: 0 };
let shown = 0;

function report(title: string, lines: string[]): void {
  if (shown++ >= Number(values.show)) return;
  const most = 60;
  const rest = lines.length > most ? [`... and ${lines.length - most} more`] : [];
  console.log([`\n=== ${title}`, ...lines.slice(0, most), ...rest].join('\n'));
}

/** Why this cannot run here. */
function obstacle({ steps, folder }: Scenario): string | undefined {
  const words = steps.flatMap((step) => (step.program === 'compose' ? step.args : []));
  if (words.includes('--dry-run')) return 'there is no --dry-run';
  const elsewhere = words.find((word) => ELSEWHERE.has(word));
  if (elsewhere) return `${elsewhere} is not a part of wci`;
  const flag = words.find((word) => /^--(ssh|builder|check|print|push|sbom|provenance|memory)\b/.test(word));
  if (flag) return `it needs ${flag} of BuildKit`;
  const texts = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => /\.ya?ml$/.test(path)).map((path) => readFileSync(join(folder, path), 'utf8'));
  if (texts.some((text) => /^\s+provider:|^models:/m.test(text))) return 'it needs a provider';
  return undefined;
}

/** The images in the files. */
async function imagesOf(folder: string, files: string[], env: Record<string, string>): Promise<string[]> {
  const args = [...files.flatMap((file) => ['-f', file]), '--profile', '*', 'config', '--images'];
  const { out } = await run(values.theirs, args, folder, env, { program: 'compose', args, env: {} });
  return [...new Set(out.split('\n').filter(Boolean))];
}

/** The lines of an output without what is different each time. */
function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) =>
    line
      .replace(/^time="[^"]*" level=warning msg=(".*")$/, (_, message: string) => `Warning: ${JSON.parse(message) as string}`)
      // Docker Compose always paints what `watch` says, and colours are the business of `cauldron compose`.
      .replace(/\x1b\[[\d;]*m/g, '')
      // Docker tries both at the same time.
      .replace(/Bind for (0\.0\.0\.0|::):/g, 'Bind for <any>:')
      // The command `rm` says this before its question.
      .replace(/^Going to remove .*/, '')
      // A system can tell about the same change more than once, and about the folder, too.
      .replace(/after \d+ changes were detected/, 'after <n> changes were detected')
      // What a build does.
      .replace(/^(#\d+ .*|-{6}| > \[.*)$/, '')
      .replace(/-run-[0-9a-f]{12}\b/g, '-run-<slug>')
      .replace(/\b[0-9a-f]{64}\b/g, '<id>')
      .replace(/\b[0-9a-f]{12}\b/g, '<id>')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return lines.filter(Boolean).sort();
}

function differentLines(theirs: string[], ours: string[]): string[] {
  const rest = [...ours];
  const missing = theirs.filter((line) => {
    const at = rest.indexOf(line);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
  return [...missing.map((line) => `- ${line}`), ...rest.map((line) => `+ ${line}`)];
}

async function play(scenario: Scenario, dockers: Docker[]): Promise<void> {
  const why = obstacle(scenario);
  if (why) {
    results.skipped++;
    return;
  }
  const project = nameOf(scenario);
  const folder = join(work, project);
  rmSync(folder, { recursive: true, force: true });
  cpSync(scenario.folder, folder, { recursive: true });
  const fill = (text: string) => text.replaceAll(PROJECT, project);
  const environment = (docker: Docker, step?: Step) => ({
    PATH: process.env.PATH!,
    HOME: home,
    DOCKER_CONFIG: join(home, '.docker'),
    DOCKER_HOST: docker.host,
    COMPOSE_MENU: 'false',
    ...Object.fromEntries(Object.entries({ ...scenario.env, ...step?.env }).map(([name, value]) => [name, fill(value)])),
  });
  const files = scenario.file ? [scenario.file] : [];
  await Promise.all(dockers.map((docker) => docker.clear(project)));
  if (scenario.pretend) {
    const images = await imagesOf(folder, files, environment(dockers[0]!));
    for (const docker of dockers) for (const image of images) await docker.pretend(image);
  }
  const root = [...files.flatMap((file) => ['-f', file]), '--project-name', project];
  let isGood = true;
  for (const [index, step] of scenario.steps.entries()) {
    write(folder, step.files ?? {});
    const meeting = new Meeting(dockers.length);
    const filled = { ...step, interruptAfter: step.interruptAfter && fill(step.interruptAfter) };
    const args = step.args.map(fill);
    const outputs = await Promise.all(
      dockers.map((docker, which) => {
        const isTheirs = (which === 0) !== (step.isSwapped === true);
        const [program, all] = step.program === 'docker' ? ['docker', args] : isTheirs ? [values.theirs, [...root, '--progress', 'plain', ...args]] : [resolve(values.ours), [...root, ...args]];
        return run(program, all, folder, environment(docker, step), filled, meeting);
      }),
    );
    const [theirs, ours] = (step.isSwapped ? outputs.toReversed() : outputs) as [Output, Output];
    let lines: string[] = [];
    for (const until = Date.now() + SETTLE; ; await sleep(500)) {
      const [a, b] = await Promise.all(dockers.map((docker) => stateOf(docker, project)));
      lines = difference(a!, b!);
      if (lines.length === 0 || Date.now() > until) break;
    }
    const title = `${scenario.name}, step ${index + 1}: ${args.join(' ')}`;
    if (theirs.code !== ours.code) lines.unshift(`- code ${theirs.code}: ${theirs.errors.trim()}`, `+ code ${ours.code}: ${ours.errors.trim()}`);
    if (values.output) {
      lines.push(...differentLines(linesOf(theirs.errors), linesOf(ours.errors)));
      if (!step.args.some((arg) => TABLES.has(arg))) lines.push(...differentLines(linesOf(theirs.out), linesOf(ours.out)));
      // Docker Compose stops listening to the containers with the first Ctrl+C, and ours goes on.
      if (step.interruptAfter) lines = lines.filter((line) => !/^\+ .* exited with code/.test(line));
    }
    if (lines.length > 0) {
      isGood = false;
      report(title, lines);
      // Everything after this would only show the same again.
      if (theirs.code !== ours.code) break;
    }
  }
  results[isGood ? 'same' : 'different']++;
  console.log(`${isGood ? 'same' : 'different'}: ${scenario.name}`);
  await Promise.all(
    dockers.map((docker) => {
      const args = [...root, 'down', '--volumes', '--remove-orphans', '--timeout', '0'];
      return run(values.theirs, args, folder, environment(docker), { program: 'compose', args, env: {} });
    }),
  );
}

/** Every folder with a Compose file goes up and down. */
function* examplesIn(folder: string, top = folder): Generator<Scenario> {
  const file = COMPOSE_FILES.find((name) => existsSync(join(folder, name)));
  if (file) {
    const step = (...args: string[]): Step => ({ program: 'compose', args, env: {} });
    const steps = [step('up', '-d'), step('up', '-d'), step('stop', '-t', '1'), step('start'), step('restart', '-t', '1'), step('down', '-v', '-t', '1')];
    yield { name: `${basename(top)}/${relative(top, folder)}`, folder, env: {}, steps, pretend: true };
  }
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') yield* examplesIn(join(folder, entry.name), top);
  }
}

const scenarios: Scenario[] = [...ownScenarios(join(work, 'own'))];
if (values.tests) scenarios.push(...readTests(values.tests).scenarios);
for (const folder of values.examples) scenarios.push(...examplesIn(resolve(folder)));

rmSync(work, { recursive: true, force: true });
mkdirSync(join(home, '.docker'), { recursive: true });
// Docker Compose is a plugin of `docker`, and builds with another one that is next to it.
symlinkSync(dirname(resolve(values.theirs)), join(home, '.docker/cli-plugins'));
const waiting = scenarios.filter((scenario) => scenario.name.includes(values.only));
const start = Date.now();
try {
  const dockers = await startDockers(DOCKERS, dirname(work));
  await Promise.all(
    Array.from({ length: Number(values.jobs) }, async () => {
      for (let scenario = waiting.shift(); scenario; scenario = waiting.shift()) {
        try {
          await play(scenario, dockers);
        } catch (error) {
          results.different++;
          report(scenario.name, [String(error)]);
        }
      }
    }),
  );
} finally {
  if (!values.keep) await stopDockers(DOCKERS);
}
console.log(`\n${JSON.stringify(results)} in ${((Date.now() - start) / 1000).toFixed(0)} s`);
process.exitCode = results.different > 0 ? 1 : 0;
