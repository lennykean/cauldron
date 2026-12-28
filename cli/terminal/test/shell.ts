// Runs the tests that BusyBox has for its shells, with our shell and with Alpine's.
// That is the same release of BusyBox on real Linux. Compares the output line by line.
//
//   node cli/terminal/test/shell.ts              all of them
//   node cli/terminal/test/shell.ts heredoc      those with "heredoc" in their name
//   node cli/terminal/test/shell.ts --record     asks Alpine again, in Docker
//   node cli/terminal/test/shell.ts --show ...   also prints both outputs
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cacheDir } from '../../../tools/cache.ts';
import { limitThisScript } from '../../../tools/limit.ts';
import { type Files, image, run } from './container.ts';
import { DIFFERENCES, RACES } from './shell-differences.ts';

const ALPINE = '127.0.0.1:5001/library/alpine:3.25.1';
const SECONDS = 60;
const PARALLEL = 3;
/** The exit code of `timeout` if the time is over. */
const KILLED = 137;

/** What the tests ask about how BusyBox was built. */
const ENV = [
  'PATH=/t/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'THIS_SH=/bin/ash', 'HOME=/root',
  'CONFIG_FEATURE_FANCY_ECHO=y', 'CONFIG_QUIET=y',
];

const options = process.argv.slice(2);
const only = options.filter((option) => !option.startsWith('--'));
const show = options.includes('--show');
const record = options.includes('--record');
limitThisScript({ megabytes: 6000, seconds: 3600 });

const root = fileURLToPath(new URL('../../..', import.meta.url));
const expectedPath = new URL('./expected/shell.json', import.meta.url);

interface Test {
  /** Such as `ash-misc/alias1`. */
  name: string;
  folder: string;
  script: string;
}

/** The tests are in BusyBox's sources. */
function findTests(): Test[] {
  const version = readFileSync(`${root}/kernel/busybox/VERSION`, 'utf8').match(/^version=(.*)$/m)![1];
  const folder = `${cacheDir}/wosix-busybox/tests-${version}`;
  if (!existsSync(folder)) {
    const source = `busybox-${version}/shell`;
    mkdirSync(`${folder}.${process.pid}`);
    execFileSync('tar', ['-xjf', `${cacheDir}/downloads/busybox-${version}.tar.bz2`, '-C', `${folder}.${process.pid}`,
      '--strip-components', '2', `${source}/ash_test`, `${source}/hush_test`]);
    renameSync(`${folder}.${process.pid}`, folder);
  }
  const tests: Test[] = [];
  for (const suite of ['ash_test', 'hush_test']) {
    for (const group of readdirSync(`${folder}/${suite}`)) {
      const path = `${folder}/${suite}/${group}`;
      if (!statSync(path).isDirectory()) continue;
      for (const script of readdirSync(path)) {
        if (script.endsWith('.tests')) tests.push({ name: `${group}/${script.slice(0, -6)}`, folder: path, script });
      }
    }
  }
  return tests.filter(({ name }) => !only.length || only.some((text) => name.includes(text)));
}

const recho = '#!/bin/sh\ni=0; for word; do i=$((i + 1)); echo "argv[$i] = <$word>"; done\n';

/** The files next to a test, in /t. */
function filesFor({ folder }: Test): Files {
  const files: Files = { '/t': {}, '/t/bin': {}, '/t/bin/recho': { content: Buffer.from(recho), mode: 0o755 } };
  for (const file of readdirSync(folder)) {
    const path = `${folder}/${file}`;
    files[`/t/${file}`] = { content: readFileSync(path), mode: statSync(path).mode & 0o777 };
  }
  return files;
}

type Outcome = [code: number, output: string];

/** Runs tests in Alpine, one after the other. */
function runInAlpine(tests: Test[]): Record<string, Outcome> {
  const quote = (text: string) => `'${text}'`;
  const script = `
    set -e
    mkdir -p /t
    run() {
      rm -rf /t; cp -a "/tests/$2" /t; mkdir /t/bin; printf '%s' "$RECHO" > /t/bin/recho; chmod 755 /t/bin/recho
      code=0
      (cd /t; exec env -i ${ENV.map(quote).join(' ')} timeout -s KILL ${SECONDS} ash "./$3") > /tmp/output 2>&1 < /dev/null || code=$?
      echo "@ $1 $code"; base64 /tmp/output
    }
    ${tests.map(({ folder, script }, index) => `run ${index} ${folder.split('/').slice(-2).join('/')} ${script}`).join('\n    ')}
  `;
  const folder = tests[0].folder.split('/').slice(0, -2).join('/');
  // The virtual machine may not see the folder, so the tests go in through a pipe.
  const name = `cauldron-cli-terminal-shell-${process.pid}`;
  const docker = (args: string[], input?: Buffer) => {
    const { status, stdout, stderr } = spawnSync('docker', args, { input, maxBuffer: 1 << 28 });
    if (status !== 0) throw new Error(`docker ${args[0]}: ${stderr}`);
    return stdout;
  };
  docker(['run', '-d', '--rm', '--name', name, '-e', `RECHO=${recho}`, ALPINE, 'sleep', '3600']);
  try {
    const tar = execFileSync('tar', ['-c', '--no-xattrs', '--no-mac-metadata', '-C', folder, '.'], { maxBuffer: 1 << 28 });
    docker(['exec', '-i', name, 'sh', '-c', 'mkdir /tests; tar -x -C /tests; chown -R root:root /tests'], tar);
    const text = docker(['exec', '-i', name, 'sh'], Buffer.from(script)).toString();
    return Object.fromEntries(text.split('@ ').slice(1).map((part) => {
      const [head, ...lines] = part.split('\n');
      const [index, code] = head.split(' ').map(Number);
      return [tests[index].name, [code, Buffer.from(lines.join(''), 'base64').toString('latin1')] as Outcome];
    }));
  } finally {
    spawnSync('docker', ['rm', '-f', name]);
  }
}

const tests = findTests();
const expected: Record<string, Outcome> = existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, 'utf8')) : {};

if (record) {
  const results = [runInAlpine(tests), runInAlpine(tests)];
  for (const { name } of tests) {
    const [first, second] = results.map((result) => result[name]);
    delete expected[name];
    if (first[0] === KILLED) console.log(`takes too long on Linux, left out: ${name}`);
    else if (JSON.stringify(first) !== JSON.stringify(second)) console.log(`not always the same on Linux, left out: ${name}`);
    else expected[name] = first;
  }
  const sorted = Object.fromEntries(Object.entries(expected).sort(([a], [b]) => (a < b ? -1 : 1)));
  mkdirSync(new URL('./expected/', import.meta.url), { recursive: true });
  writeFileSync(expectedPath, `{\n${Object.entries(sorted).map(([name, outcome]) =>
    `${JSON.stringify(name)}: ${JSON.stringify(outcome)}`).join(',\n')}\n}\n`);
  console.log(`recorded ${Object.keys(sorted).length} tests`);
  process.exit(0);
}

const system = image();
let same = 0;
let explained = 0;
let different = 0;
let lines = 0;
const queue = tests.filter(({ name }) => expected[name] && !RACES.has(name));

async function work(): Promise<void> {
  for (let test; (test = queue.shift()); ) {
    const { name, script } = test;
    const [code, output] = expected[name];
    const result = await run({ ...system, ...filesFor(test) }, ['/bin/sh', '-c', `cd /t; exec ash ./${script}`], ENV, SECONDS);
    const [theirs, ours] = [output.split('\n'), result.output.split('\n')];
    lines += theirs.length;
    const isSame = code === result.code && output === result.output;
    const reason = DIFFERENCES[name];
    if (isSame && !reason) same++;
    else if (!isSame && reason) explained++;
    else {
      different++;
      if (isSame) {
        console.log(`SAME NOW   ${name}: remove it from shell-differences.ts`);
        continue;
      }
      console.log(`DIFFERENT  ${name}`);
      const at = theirs.findIndex((line, index) => line !== ours[index]);
      if (code !== result.code) console.log(`    exit code: Linux ${code}, here ${result.code}`);
      if (output !== result.output) {
        const line = at < 0 ? theirs.length : at;
        console.log(`    line ${line + 1}: Linux ${JSON.stringify(theirs[line])}, here ${JSON.stringify(ours[line])}`);
      }
      if (show) console.log(`--- Linux\n${output}--- here\n${result.output}---`);
      for (const text of result.log) console.log(`    log: ${text}`);
    }
  }
}
await Promise.all(Array.from({ length: PARALLEL }, work));
console.log(`${same} of ${same + explained + different} tests do the same as on Linux, ${lines} lines of output.`);
if (explained) console.log(`${explained} differ for a reason that shell-differences.ts explains.`);
if (different) console.log(`${different} differ without an explanation.`);
process.exit(different ? 1 : 0);
