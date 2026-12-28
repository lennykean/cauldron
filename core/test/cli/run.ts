/**
 * Runs the official `docker` command against our engine, with the real machine and real images, and
 * compares what it prints with the transcripts in this folder:
 *
 *     npm run cli                         all of them
 *     npm run cli -- run logs             only run.txt and logs.txt
 *     npm run cli -- --docker run         against the real Docker that tools/env.sh selects
 *     npm run cli -- --docker --write run the same, and takes over what it prints
 *     npm run cli -- --host ADDRESS       against any other host, such as our daemon in another process
 *
 * A transcript is a list of commands for a shell. Each one begins with `$ `, and goes on in lines that
 * begin with `> `. The lines after it that are indented are its output, and `[3]` is its exit code, if
 * that is not 0. The output comes from the real Docker, so that our engine has to do the same. If
 * something is different on purpose, the file begins with `# Only for wci`.
 *
 * Everything in one file runs in one shell, in an empty folder. Containers, networks, volumes and images
 * have names that begin with `$n-`. The output does not show that part, and `normalize` replaces what is
 * different each time. What has such a name is removed at the end.
 *
 * `docker compose` is a plugin of the command. It has to be in .cache/tools/docker-cli/cli-plugins of
 * the main folder. Without it, compose.txt is left out.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { finish } from '../../../tools/finish.ts';
import { startLimited } from '../../../tools/limit.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { serve } from '../../web/daemon.ts';
import { dockerSocket } from '../docker.ts';

interface Step {
  /** The lines before it: comments, and empty ones. */
  before: string[];
  command: string;
  output: string[];
}

/** How long one command may take, in seconds. Other work runs on this PC at the same time. */
const PATIENCE = Number(process.env.PATIENCE ?? 90);
/** Comes after the output of each command, followed by the exit code. */
const MARK = '\x1e';

const SHELL = `
exec 2>&1
while IFS= read -r -d '' command <&3; do
  eval "$command" < /dev/null
  printf '\\n${MARK}%d\\n' $?
done`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { docker: { type: 'boolean' }, write: { type: 'boolean' }, host: { type: 'string' } },
});

const here = import.meta.dirname;
const work = join(here, '../../.work');
mkdirSync(work, { recursive: true });
const temporary = mkdtempSync(join(work, 'cli-'));
const config = join(process.env.CAULDRON_MAIN ?? join(here, '../../..'), '.cache/tools/docker-cli');
const hasCompose = existsSync(join(config, 'cli-plugins/docker-compose'));

const { host, close } = await openHost();
let failures = 0;
try {
  await prepareImage('alpine');
  for (const name of names()) failures += (await play(name)) ? 0 : 1;
} finally {
  await close();
  rmSync(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
await finish(failures ? 1 : 0);

/** What the commands talk to. */
async function openHost(): Promise<{ host: string; close(): Promise<void> }> {
  const other = values.host ?? (values.docker && `unix://${dockerSocket()}`);
  if (other) return { host: other, close: async () => {} };
  const cauldron = await Cauldron.start({ folder: join(temporary, 'engine'), parts: 'machine' });
  // The path of a socket has to be short.
  const daemon = await serve(cauldron, { socket: `/tmp/cauldron-cli-${process.pid}.sock` });
  return {
    host: daemon.url,
    async close() {
      await daemon.close();
      cauldron.stop();
    },
  };
}

/** All transcripts use the image `alpine`, and some need others. The real Docker gets them from the mirror. */
async function prepareImage(image: string): Promise<void> {
  const mirrored = `${process.env.CAULDRON_MIRROR}/library/${image}`;
  const pull = values.docker ? `docker pull -q ${mirrored} && docker tag ${mirrored} ${image}` : `docker pull -q ${image}`;
  const shell = openShell(temporary, 'image');
  const { code, output } = await shell.run(`docker image inspect ${image} > /dev/null 2>&1 || { ${pull}; }`);
  await shell.close();
  if (code !== 0) throw new Error(`There is no image: ${output}`);
}

function names(): string[] {
  const all = readdirSync(here).filter((name) => name.endsWith('.txt')).map((name) => name.slice(0, -4));
  const unknown = positionals.filter((name) => !all.includes(name));
  if (unknown.length) throw new Error(`There is no transcript with the name ${unknown.join(', ')}. These exist: ${all.join(', ')}`);
  return positionals.length ? positionals : all;
}

/** Returns whether everything was as in the transcript. */
async function play(name: string): Promise<boolean> {
  const path = join(here, `${name}.txt`);
  const text = readFileSync(path, 'utf8');
  if (values.docker && text.startsWith('# Only for wci')) return skip(name, 'it is only for wci');
  if (text.includes('docker compose') && !hasCompose) return skip(name, `docker-compose is not in ${config}/cli-plugins`);
  const needed = /^# Needs (.*)\.$/m.exec(text)?.[1].split(', ') ?? [];
  for (const image of needed) await prepareImage(image);

  const { steps, after } = parse(text);
  const folder = join(temporary, name);
  mkdirSync(folder);
  const prefix = `cauldron-engine-cli-${process.pid}-${name}`;
  const shell = openShell(folder, prefix);
  const start = performance.now();
  const problems: string[] = [];
  for (const step of steps) {
    const { code, output } = await shell.run(step.command);
    const lines = normalize(output, prefix);
    if (code !== 0) lines.push(`[${code}]`);
    if (lines.join('\n') !== step.output.join('\n')) problems.push(describe(step, lines));
    step.output = lines;
    if (code === null) break;
  }
  await shell.close();
  await cleanUp(prefix);
  if (values.write) writeFileSync(path, format(steps, after));
  const time = `${((performance.now() - start) / 1000).toFixed(1)} s`;
  console.log(problems.length ? `✖ ${name}: ${problems.length} of ${steps.length} commands are different (${time})` : `✔ ${name}: ${steps.length} commands (${time})`);
  for (const problem of problems) console.log(problem);
  return problems.length === 0;
}

function skip(name: string, why: string): boolean {
  console.log(`- ${name}: left out, because ${why}`);
  return true;
}

// --- Transcripts ---------------------------------------------------------------------------

function parse(text: string): { steps: Step[]; after: string[] } {
  const steps: Step[] = [];
  let before: string[] = [];
  for (const line of text.trimEnd().split('\n')) {
    const step = steps.at(-1);
    const isNext = before.length > 0 || !step;
    if (line.startsWith('$ ')) {
      steps.push({ before, command: line.slice(2), output: [] });
      before = [];
    } else if (!isNext && /^>( |$)/.test(line)) step.command += `\n${line.slice(2)}`;
    else if (!isNext && /^( {2}|\[\d+\]$)/.test(line)) step.output.push(line.replace(/^ {2}/, ''));
    else if (line === '' || line.startsWith('#')) before.push(line);
    else throw new Error(`This line has no meaning here: ${line}`);
  }
  return { steps, after: before };
}

function format(steps: Step[], after: string[]): string {
  const lines = steps.flatMap(({ before, command, output }) => [...before, ...`$ ${command.replaceAll('\n', '\n> ')}`.split('\n').map((line) => line.trimEnd()), ...indent(output)]);
  return `${[...lines, ...after].join('\n')}\n`;
}

function indent(output: string[]): string[] {
  return output.map((line) => (/^\[(\d+|null)\]$/.test(line) ? line : `  ${line}`));
}

function describe({ command, output }: Step, lines: string[]): string {
  const [expected, actual] = [output, lines].map((it) => indent(it).join('\n    ') || '  (nothing)');
  return `\n  $ ${command.replaceAll('\n', '\n  > ')}\n  has to print\n    ${expected}\n  but prints\n    ${actual}`;
}

/** Replaces what is different each time. Columns are as wide as their longest text, which can be an ID. */
function normalize(output: string, prefix: string): string[] {
  const text = output
    .replaceAll('\r\n', '\n')
    .replaceAll('\x1b', '\\e')
    .replaceAll(`${temporary}/`, '<work>/')
    .replaceAll(`${prefix}-`, '')
    .replace(/\b[0-9a-f]{64}\b/g, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12}\b/g, '<id>')
    .replace(/\b(?:About an? |Less than a |\d+ )(?:second|minute|hour|day|week|month|year)s?\b/g, '<time>')
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z| ?[+-]\d\d:?\d\d)?( [A-Z]{3,4}\b)?/g, '<date>')
    .replace(/\b\d\d:\d\d:\d\d\.\d{9}Z/g, '<time of day>')
    .replace(/\b(172|192\.168)(\.\d+){2,3}\b/g, '<address>')
    .replace(/:(3[2-9]|[45]\d|6[0-5])\d{3}\b/g, ':<port>')
    // As `ls -l` shows it.
    .replace(/\b[A-Z][a-z]{2} [ 123]\d \d\d:\d\d\b/g, '<date>')
    // Real Docker also says which of its parts could not start the program.
    .replace(/(failed to create task for container|OCI runtime exec failed): .*?(?=exec: )/g, '')
    .trimEnd();
  if (!text) return [];
  return text.split('\n').map((line) => line.replace(/(\S) {2,}(?=\S)/g, '$1  ').trimEnd());
}

// --- The shell -----------------------------------------------------------------------------

function openShell(folder: string, prefix: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, DOCKER_HOST: host, DOCKER_CONFIG: config, DOCKER_CLI_HINTS: 'false', TERMINAL: join(here, 'in-terminal.py'), n: prefix };
  delete env.DOCKER_CONTEXT;
  const { child, stop } = startLimited('bash', ['-c', SHELL], { cwd: folder, env, stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  const commands = child.stdio[3] as Writable;
  commands.on('error', () => {});
  let output = '';
  let changed = Promise.withResolvers<void>();
  const wake = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };
  let hasEnded = false;
  (child.stdout as Readable).setEncoding('utf8').on('data', (text: string) => {
    output += text;
    wake();
  });
  child.once('close', () => {
    hasEnded = true;
    wake();
  });
  return {
    /** The code is null if the command did not end, and then there can be no other one. */
    async run(command: string): Promise<{ code: number | null; output: string }> {
      commands.write(`${command}\0`);
      let isLate = false;
      const timer = setTimeout(() => {
        isLate = true;
        wake();
      }, PATIENCE * 1000);
      while (true) {
        const end = new RegExp(`\n${MARK}(\\d+)\n`).exec(output);
        if (end || isLate || hasEnded) {
          clearTimeout(timer);
          const text = end ? output.slice(0, end.index) : `${output}\n(This has not ended after ${PATIENCE} s.)`;
          output = end ? output.slice(end.index + end[0].length) : '';
          return { code: end ? Number(end[1]) : null, output: text };
        }
        await changed.promise;
      }
    },
    close: stop,
  };
}

/** Removes everything whose name begins like this, and nothing else. */
async function cleanUp(prefix: string): Promise<void> {
  const shell = openShell(temporary, prefix);
  for (const command of [
    'docker ps -aq --filter "name=^/$n-" | xargs docker rm -f -v',
    'docker network ls -q --filter "name=^$n-" | xargs docker network rm',
    'docker volume ls -q --filter "name=^$n-" | xargs docker volume rm',
    'docker images --format "{{.Repository}}:{{.Tag}}" | grep "^$n-" | xargs docker rmi -f',
  ]) {
    await shell.run(command);
  }
  await shell.close();
}
