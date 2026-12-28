/**
 * Compares what our `config` says about Compose files with what Docker Compose says.
 *
 *     node test/compose/config.ts [--show=N] [--only=TEXT] [--errors] FOLDER...
 *
 * With `--errors`, it compares what both say about files that are wrong.
 *
 * It takes all YAML files in these folders that look like Compose files, and such texts in Go files
 * and in Markdown, which are the tests of compose-go and the examples in the specification.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ours: { type: 'string', default: 'target/debug/examples/config' },
    theirs: { type: 'string', default: process.env.DOCKER_COMPOSE ?? '' },
    work: { type: 'string', default: '.work/compose-config' },
    show: { type: 'string', default: '10' },
    only: { type: 'string', default: '' },
    errors: { type: 'boolean', default: false },
  },
});

const MODES = values.errors ? [[]] : [
  [],
  ['--format', 'json'],
  ['--no-interpolate'],
  ['--no-interpolate', '--format', 'json'],
  ['--no-normalize'],
  ['--no-path-resolution'],
  ['--no-consistency', '--no-env-resolution'],
  ['--no-consistency', '--format', 'json'],
  ['--hash', '*'],
  ['--images'],
  ['--variables'],
];

/** Compose must not get anything from the shell that runs this. */
const environment = { HOME: '/home/somebody', PATH: process.env.PATH!, FOO: 'foo', BAR: 'bar', EMPTY: '' };

interface Output {
  code: number | null;
  out: string;
  errors: string;
}

function run(program: string, folder: string, args: string[]): Promise<Output> {
  return new Promise((done, fail) => {
    const child = spawn(program, args, { cwd: folder, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = { out: '', errors: '' };
    child.stdout.setEncoding('utf8').on('data', (text) => (output.out += text));
    child.stderr.setEncoding('utf8').on('data', (text) => (output.errors += text));
    child.on('error', fail);
    child.on('close', (code) => done({ code, ...output }));
  });
}

const looksLikeCompose = (text: string) => /^(services|include|networks|volumes|jobs|name|extends):/m.test(text);

/** The texts between backticks in Go code. Tabs at the beginning of lines come from Go. */
function textsInGo(code: string): string[] {
  const texts = [...code.matchAll(/`([^`]*)`/g)].map((match) => match[1]!);
  return texts.map((text) => text.replace(/^\n/, '').replace(/^\t+/gm, (tabs) => '  '.repeat(tabs.length))).filter(looksLikeCompose);
}

/** The code blocks of a page. */
function textsInMarkdown(page: string): string[] {
  const texts = [...page.matchAll(/^( *)```ya?ml[^\n]*\n([^]*?)^ *```/gm)].map(([, indent, text]) => text!.replaceAll(new RegExp(`^${indent}`, 'gm'), ''));
  return texts.filter(looksLikeCompose);
}

function* filesIn(folder: string): Generator<string> {
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    if (name === '.git' || name === '.github' || name === 'node_modules') continue;
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) yield* filesIn(path);
    else yield path;
  }
}

const work = resolve(values.work);
rmSync(work, { recursive: true, force: true });
const files: string[] = [];
for (const path of positionals.map((path) => resolve(path)).flatMap((path) => (statSync(path).isDirectory() ? [...filesIn(path)] : [path]))) {
  if (/\.ya?ml$/.test(path) && looksLikeCompose(readFileSync(path, 'utf8'))) files.push(path);
  const texts = path.endsWith('.go') ? textsInGo : path.endsWith('.md') ? textsInMarkdown : undefined;
  if (texts) {
    texts(readFileSync(path, 'utf8')).forEach((text, index) => {
      const folder = join(work, basename(path).replace(/\.\w+$/, ''), String(index + 1));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'compose.yaml'), text);
      files.push(join(folder, 'compose.yaml'));
    });
  }
}

const counts = { same: 0, sameFailure: 0, otherMessage: 0, different: 0, theyFail: 0, weFail: 0 };
let shown = 0;
function show(title: string, text: string): void {
  if (shown++ < Number(values.show)) console.log(`\n=== ${title}\n${text.trimEnd()}`);
}

/** The first lines that differ, with a few lines before them. */
function difference(theirs: string, ours: string): string {
  const [a, b] = [theirs.split('\n'), ours.split('\n')];
  let first = 0;
  while (first < a.length && a[first] === b[first]) first++;
  const from = Math.max(0, first - 4);
  return [...a.slice(from, first).map((line) => `  ${line}`), ...a.slice(first, first + 6).map((line) => `- ${line}`), ...b.slice(first, first + 6).map((line) => `+ ${line}`)].join('\n');
}

/** Docker Compose prints the values of secrets if it does not interpolate. We never do. */
const withoutSecrets = (text: string) => text.replace(/^ *x-#value: .*\n/gm, '').replace(/,\n *"x-#value": .*/g, '');

/** What both say about files that are wrong, line by line, without differences that we want. */
function messages(text: string): string[] {
  const warning = /^time="[^"]*" level=warning msg="((?:[^"\\]|\\.)*)"$/;
  const lines = text.trim().split('\n').map((line) =>
    line
      .replace(warning, (_, message) => `Warning: ${JSON.parse(`"${message}"`)}`)
      // The parsers have their own words. Theirs often names the line before.
      .replace(/yaml: line \d+: .*/, 'yaml: line N')
      .replace(/yaml: construct errors: line \d+: (go-yaml load error in constructor at L\d+\.C\d+: )?/, '')
      // They say this about services.
      .replace(/\.([^. ]+) false schema$/, " additional properties '$1' not allowed")
      .replace(/, did you mean '.*'\?$/, '')
      // If there is a choice, they only name the first type.
      .replace(/ must be an? .*/, ' has another type')
      .replace(/strconv\.\w+: parsing (".*"): invalid syntax/, 'invalid number: $1')
      // They do not say which item of a list it is.
      .replace(/\[\d+\]/g, '.[]'),
  );
  // One line about all of them.
  return lines.flatMap((line) => {
    const [, place, names] = /^(validating .*: \S*) additional properties (.*) not allowed$/.exec(line) ?? [];
    return names ? names.split(', ').map((name) => `${place} ${name}`) : [line];
  });
}

async function compare(file: string, mode: string[]): Promise<void> {
  const args = ['-f', file, 'config', ...mode];
  const [theirs, ours] = await Promise.all([run(values.theirs, dirname(file), args), run(resolve(values.ours), dirname(file), args)]);
  const title = `${file} ${mode.join(' ')}`;
  if (theirs.code === 0 && ours.code === 0) {
    // They list these in no order.
    const isList = mode[0] === '--images' || mode[0] === '--variables';
    const sorted = (text: string) => (isList ? text.split('\n').sort().join('\n') : text);
    theirs.out = withoutSecrets(theirs.out);
    if (sorted(theirs.out) === sorted(ours.out)) counts.same++;
    else {
      counts.different++;
      show(title, difference(sorted(theirs.out), sorted(ours.out)));
    }
  } else if (theirs.code !== 0 && ours.code !== 0) {
    // We say everything that is wrong, and they only the first thing.
    const said = new Set(messages(ours.errors));
    if (!values.errors || messages(theirs.errors).every((line) => said.has(line))) counts.sameFailure++;
    else {
      counts.otherMessage++;
      show(title, `theirs: ${theirs.errors.trim()}\nours:   ${ours.errors.trim()}`);
    }
  } else if (theirs.code !== 0 && mode[0] === '--variables') {
    // We list the variables of files that are wrong, too.
    counts.sameFailure++;
  } else if (theirs.code !== 0) {
    counts.theyFail++;
    show(`${title}: only they fail`, theirs.errors);
  } else {
    counts.weFail++;
    show(`${title}: only we fail`, ours.errors);
  }
}

const jobs = files.filter((file) => file.includes(values.only)).flatMap((file) => MODES.map((mode) => [file, mode] as const));
await Promise.all(
  Array.from({ length: 3 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await compare(...job);
  }),
);
console.log(`\n${files.length} files: ${JSON.stringify(counts)}`);
process.exitCode = counts.different + counts.theyFail + counts.weFail > 0 ? 1 : 0;
