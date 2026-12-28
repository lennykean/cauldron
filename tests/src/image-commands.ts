// The suites `images` and `images-amd64`: commands in real images. The lists are in
// `tests/images`, and `tests/images/expected` has what the commands do on real Docker.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import lists, { about, firstAnswers } from '../images/index.ts';
import type { Entry } from './commands.ts';
import { difference } from './difference.ts';
import { Docker } from './docker.ts';
import { type Expected, readExpected, writeExpected } from './expected.ts';
import { imageTable } from './image-table.ts';
import { getImage } from './images.ts';
import { testsFolder } from './paths.ts';
import { whyStopped, withLog } from './results.ts';
import type { Case, Command, Outcome, Result, Suite, Target } from './types.ts';

export interface ImageCase {
  id: string;
  /** With `-amd64` at the end for that architecture. */
  image: string;
  name: string;
  entry: Entry;
  /** The folder with the files that the command can name. */
  folder: string;
}

/** Every case exists for both architectures. */
const casesFor = (suite: string, suffix: string): ImageCase[] =>
  Object.entries(lists).flatMap(([list, groups]) =>
    groups.flatMap(({ images, cases }) =>
      images.flatMap((image) =>
        Object.entries(cases).map(([name, entry]) => ({
          id: `${suite}/${image}/${name}`,
          image: image + suffix,
          name,
          entry,
          folder: join(testsFolder, 'images', list),
        })),
      ),
    ),
  );

const amd64 = /-amd64$/;
const all = [...casesFor('images', ''), ...casesFor('images-amd64', '-amd64')];

const byId = new Map(all.map((one) => [one.id, one]));
if (byId.size < all.length) {
  throw new Error(`Two cases have the same name: ${all.find((one) => byId.get(one.id) !== one)?.id}`);
}

export const findCase = (id: string): ImageCase | undefined => byId.get(id);

/**
 * For amd64, only what has to differ from arm64 is recorded. The time is always that of arm64:
 * the VM runs amd64 in an emulator, so that its times say nothing about real Docker.
 */
function expectedFor({ image, name }: ImageCase): Expected | undefined {
  const arm64 = readExpected(image.replace(amd64, '')).get(name);
  const own = amd64.test(image) ? readExpected(image).get(name) : undefined;
  return own ? { ...own, ms: arm64?.ms ?? own.ms } : arm64;
}

/** The paths of all files that `path` names: the file itself, or everything in the folder. */
function filesAt(folder: string, path: string): string[] {
  const full = join(folder, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full).sort().flatMap((name) => filesAt(folder, `${path}/${name}`));
}

function filesFor({ entry, folder }: ImageCase): string[] {
  const words = typeof entry.run === 'string' ? (entry.run.match(/[\w.@-][\w.@/-]*/g) ?? []) : [];
  const names = [...words, ...(entry.files ?? [])].filter((word) => !/^\.*$/.test(word));
  return [...new Set(names.flatMap((name) => filesAt(folder, name.replace(/\/$/, ''))))];
}

/** Removes the spaces that all lines begin with. */
function dedent(text: string): string {
  const lines = text.replace(/^\n/, '').trimEnd().split('\n');
  const indents = lines.filter((line) => line.trim()).map((line) => /^ */.exec(line)![0].length);
  return lines.map((line) => line.slice(Math.min(...indents))).join('\n');
}

/** Writes the files, which are arguments, with nothing but the shell itself. */
const writeFiles = 'while [ $# -gt 0 ]; do printf %s "$2" >"$1"; shift 2; done';

/**
 * Measures the time of a command from inside the container, to a hundredth of a second.
 * Without /proc, the time of the whole container has to do.
 */
const measure = (command: string): string => `[ -r /proc/uptime ] && read cauldron_start _ </proc/uptime
(
${command}
)
cauldron_code=$?
[ "$cauldron_start" ] || exit $cauldron_code
read cauldron_end _ </proc/uptime
hundredths() { echo $((\${1%.*} * 100 + 1\${1#*.} - 100)); }
echo
echo "[took $((($(hundredths $cauldron_end) - $(hundredths $cauldron_start)) * 10)) ms]"
exit $cauldron_code`;

/** `measured` is for benchmarks, and for finding out how long the others take on real Docker. */
export function commandFor(one: ImageCase, measured = one.entry.benchmark !== undefined): Command {
  const { entry, folder, image } = one;
  const { input, env, user, typing, entrypoint, shell = 'sh' } = entry;
  const isFile = input !== undefined && /^[\w./-]+$/.test(input) && existsSync(join(folder, input));
  const command: Command = {
    image,
    args: [],
    env,
    user,
    entrypoint,
    typing,
    terminal: entry.terminal ?? typing !== undefined,
    input: isFile ? readFileSync(join(folder, input), 'utf8') : input,
  };
  if (Array.isArray(entry.run)) {
    return { ...command, args: measured ? ['sh', '-c', measure('exec "$@"'), 'sh', ...entry.run] : entry.run };
  }

  const files = filesFor(one);
  const folders = new Set(files.filter((file) => file.includes('/')).map((file) => file.replace(/\/[^/]*$/, '')));
  const lines = [measured ? measure(dedent(entry.run)) : dedent(entry.run)];
  if (files.length) lines.unshift(['cd /tmp', ...[...folders].map((path) => `mkdir -p ${path}`), writeFiles].join('\n'));
  const contents = files.flatMap((file) => [file, readFileSync(join(folder, file), 'utf8')]);
  return { ...command, args: [shell, '-c', lines.join('\n'), ...(files.length ? [shell, ...contents] : [])] };
}

/** Stands for everything that decides what a command prints, apart from the image. */
export function hashOf(one: ImageCase): string {
  const { image, ...command } = commandFor(one, false);
  const replacements = (one.entry.replace ?? []).map(([pattern, text]) => [String(pattern), text]);
  return createHash('sha256').update(JSON.stringify([command, replacements])).digest('hex').slice(0, 6);
}

/** What a program did, without what differs from run to run. */
function clean({ entry }: ImageCase, { code, stdout, stderr, ms }: Outcome): Expected {
  const took = /\r?\n\[took (\d+) ms\]\r?\n$/.exec(stdout);
  if (took) {
    ms = Number(took[1]);
    stdout = stdout.slice(0, took.index);
  }
  for (const [pattern, text] of entry.replace ?? []) {
    stdout = stdout.replace(pattern, text);
    stderr = stderr.replace(pattern, text);
  }
  return { code: code ?? -1, stdout, stderr, ms };
}

/** Says what is different. Null if everything is the same. */
function compare(expected: Expected, actual: Expected): string | null {
  const texts: string[] = [];
  if (expected.code !== actual.code) texts.push(`It returned ${actual.code} instead of ${expected.code}.`);
  for (const stream of ['stdout', 'stderr'] as const) {
    const different = difference(expected[stream], actual[stream]);
    if (different) texts.push(`${stream}:\n${different}`);
  }
  return texts.length ? texts.join('\n') : null;
}

const limitFor = ({ entry }: ImageCase, expected: Expected): number =>
  entry.limit ?? Math.min(300, Math.round(20 + (expected.ms / 1000) * 60));

async function check(target: Target, one: ImageCase): Promise<Result> {
  const { id } = one;
  const expected = expectedFor(one);
  if (!expected) return { id, verdict: 'skipped', details: 'Nothing is recorded yet. Use --record.' };
  if (expected.command && expected.command !== hashOf(one)) {
    return { id, verdict: 'skipped', details: 'The command has changed since it was recorded. Use --record.' };
  }
  const limit = limitFor(one, expected);
  const outcome = await target.run(commandFor(one), limit);
  const actual = clean(one, outcome);
  const result = { id, ms: actual.ms, expectedMs: expected.ms, cpuMs: outcome.cpuMs };
  if (outcome.broken) return { ...result, verdict: 'broken', details: withLog(outcome.broken, outcome) };
  const different = compare(expected, actual) ?? undefined;
  if (outcome.timedOut) {
    const soFar = compare(expected, { ...actual, code: expected.code });
    return { ...result, verdict: 'timeout', details: withLog([whyStopped(outcome, limit), soFar].filter(Boolean).join('\n'), outcome) };
  }
  if (!different) return { ...result, verdict: 'pass' };
  const crashed = actual.code >= 128 && actual.code !== expected.code;
  return { ...result, verdict: crashed ? 'crash' : 'differs', details: withLog(different, outcome) };
}

let nextCpu = 0;

/**
 * Runs a case three times under different conditions, and stores what it does if that is always
 * the same.
 *
 * The time is measured inside the container, because a busy PC needs seconds to start one. The
 * shortest one that anybody has ever seen counts: others can only make a program slower.
 *
 * For amd64, a single run is enough if it does the same as arm64. Nothing is stored then.
 */
async function record(one: ImageCase, docker: Target): Promise<string | null> {
  const run = async (where: Target, measured?: boolean): Promise<Expected | string> => {
    const outcome = await where.run(commandFor(one, measured), 300);
    if (outcome.broken) return outcome.broken;
    if (outcome.timedOut) return `It did not end in 300 seconds.\n${outcome.stdout}${outcome.stderr}`;
    return clean(one, outcome);
  };
  const arm64 = amd64.test(one.image) ? readExpected(one.image.replace(amd64, '')).get(one.name) : undefined;
  if (amd64.test(one.image) && !arm64) return 'Record it for arm64 first.';
  const first = await run(docker);
  if (typeof first === 'string') return first;
  if (arm64 && !compare(arm64, first)) return null;

  // Measuring puts a shell around the command. If the output shows that, it runs again without.
  let second = one.entry.entrypoint ? 'cannot be measured' : await run(docker, true);
  if (typeof second === 'string' || compare(first, second)) second = await run(docker);
  const slow = new Docker({ CpusetCpus: String(nextCpu++ % 8), NanoCpus: first.ms < 5000 ? 3e8 : 6e8 });
  const third = await run(slow);
  for (const [condition, other] of [['the second time', second], ['with a single, slow CPU', third]] as const) {
    if (typeof other === 'string') return `${condition}: ${other}`;
    const different = compare(first, other);
    if (different) return `It does something else ${condition}:\n${different}`;
  }

  let ms = arm64?.ms ?? Math.min(first.ms, (second as Expected).ms);
  const before = readExpected(one.image).get(one.name);
  if (before && !compare(before, first)) ms = Math.min(ms, before.ms);
  const order = all.filter(({ image }) => image === one.image).map(({ name }) => name);
  writeExpected(one.image, one.name, { ...first, ms, command: hashOf(one) }, order);
  return null;
}

const quote = (text: string): string => (/^[\w./:=@%+,-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

async function show(one: ImageCase): Promise<string> {
  const { args, env = [], user, terminal, entrypoint, input, typing } = commandFor(one);
  const { reference, platform } = await getImage(one.image);
  const options = [
    '--rm', terminal ? '-it' : '-i', '--platform', `linux/${platform}`, '--network', 'none', '--hostname', 'test',
    ...env.flatMap((variable) => ['-e', variable]),
    ...(user ? ['-u', user] : []),
    ...(entrypoint || !args.length ? [] : ['--entrypoint', args[0]]),
  ];
  const command = ['docker', 'run', ...options, reference, ...(entrypoint ? args : args.slice(1))].map(quote).join(' ');
  const typed = typing?.map(({ after, type }) => `# After ${JSON.stringify(after)}, type ${JSON.stringify(type)}`) ?? [];
  return [...typed, terminal ? command : `printf %s ${quote(input ?? '')} | ${command}`].join('\n');
}

/** What the time of a case says something about, if it does. For amd64, there is no real Docker to compare with. */
function measures({ id, image, name, entry }: ImageCase): Case['measures'] {
  if (!id.startsWith('images/')) return undefined;
  const [first, what] = firstAnswers[image] ?? [];
  if (name === first) return { kind: 'start', what };
  return entry.benchmark ? { kind: 'work', what: entry.benchmark } : undefined;
}

function suite(name: string, title: string): Suite {
  const own = all.filter(({ id }) => id.startsWith(`${name}/`));
  return {
    name,
    cases: () =>
      own.map((one, index): Case => ({
        id: one.id,
        measures: measures(one),
        // The first list starts with what needs the least: single programs that print something.
        quick: index < 8,
        run: (target) => check(target, one),
        record: (docker) => record(one, docker),
        show: () => show(one),
        command: () => commandFor(one),
        group: measures(one)?.kind === 'start' ? 'first-answers' : undefined,
      })),
    groupOf: () => title,
    report: (results) => {
      const byName = new Map(results.map((result) => [result.id, result]));
      return imageTable(title, own.flatMap(({ id }) => byName.get(id) ?? []), (image) => about[image] ?? '');
    },
  };
}

export const images = suite('images', 'Commands in images');
export const imagesAmd64 = suite('images-amd64', 'Commands in images for amd64');
