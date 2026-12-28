// Repeats what the CPU of this PC did, in the interpreter as wasm and as translated code. It has to be an
// arm64 CPU.
//   node cpu/test/translate/replay.mjs                  all tests in cpu/crates/arm64/tests/hardware
//   node cpu/test/translate/replay.mjs bitfield add_    only those with these parts in their names
//   --runs=0.1        a tenth of all runs. Otherwise each test has 100,000 or more
//   --seed=7          other random numbers
//   --threads=2       how many threads run instructions on the CPU
//   --chrome          in Chrome, by default with --runs=0.02, because the records go through a file
//   --save=FILE       only writes the records to a file. --runs=1 takes about 5 GB
//   --from=FILE       repeats the records in a file, on any PC
//   --list            shows all classes, and which ones have instructions without a rule
//
// This is how rules for the translator get tested: a rule is right if it does what the CPU does. --list also
// shows for which instructions the interpreter had to help, because there is no rule.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Replay } from './replay-records.mjs';
import { files } from './trial.mjs';

const { values, positionals: names } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string' },
    seed: { type: 'string', default: '1' },
    threads: { type: 'string', default: '2' },
    chrome: { type: 'boolean' },
    save: { type: 'string' },
    from: { type: 'string' },
    list: { type: 'boolean' },
  },
});
const cpu = fileURLToPath(new URL('../..', import.meta.url));
const runs = values.runs ?? (values.chrome ? '0.02' : '1');

if (process.arch !== 'arm64' && !values.from) {
  console.log('This PC has another CPU, so there is nothing to compare with.');
  process.exit(0);
}

const folder = mkdtempSync(join(tmpdir(), 'replay-'));
process.on('exit', () => rmSync(folder, { recursive: true }));

if (values.save) {
  await runOnCpu(resolve(values.save));
} else {
  if (spawnSync(process.execPath, [join(cpu, 'test/build-trial.mjs')], { stdio: 'inherit' }).status) process.exit(1);
  const { classes, report } = await (values.chrome ? inChrome() : inNode());
  console.log(report + summary(classes));
  const isFine = classes.length > 0 && classes.every(({ runs, mistakes }) => runs > 0 && mistakes.every((count) => count === 0));
  process.exitCode = isFine ? 0 : 1;
}

/** Runs the tests on the CPU, which write their records to a file or a pipe. */
async function runOnCpu(path) {
  const output = execFileSync('cargo', ['test', '--release', '-q', '-j3', '-p', 'arm64', '--test', 'hardware', '--no-run',
    '--message-format=json'], { cwd: cpu, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 28 });
  const messages = output.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  const { executable } = messages.find((m) => m.reason === 'compiler-artifact' && m.target.name === 'hardware');
  const log = join(folder, 'log');
  // The shell opens the file first. Otherwise, somebody who reads from the pipe would wait forever if no
  // test writes anything. The pipe ends when the tests do.
  const tests = spawn('sh', ['-c', 'exec 3> "$RECORD"; exec "$0" "$@"', executable, `--test-threads=${values.threads}`, ...names], {
    cwd: join(cpu, 'crates/arm64'),
    env: { ...process.env, RECORD: path, RUNS: runs, SEED: values.seed },
    stdio: ['ignore', openSync(log, 'w'), 'inherit'],
  });
  const status = await new Promise((resolve) => tests.on('close', resolve));
  if (status !== 0) throw new Error(`The interpreter as native code is wrong:\n${readFileSync(log, 'utf8')}`);
}

async function inNode() {
  const load = (name) => new WebAssembly.Module(readFileSync(join(cpu, 'dist/trial', name)));
  const replay = new Replay(Object.fromEntries(files.map((name) => [name, load(name)])));
  let path = values.from;
  let tests;
  if (!path) {
    // Millions of records would fill the disk.
    path = join(folder, 'pipe');
    execFileSync('mkfifo', [path]);
    tests = runOnCpu(path);
    // This waits for nothing else, so a failure must not go unnoticed until the end.
    tests.catch(() => {});
  }
  const file = openSync(path, 'r');
  for (;;) {
    const count = readSync(file, replay.room);
    if (count === 0) break;
    replay.arrived(count);
  }
  closeSync(file);
  await tests;
  return replay.end();
}

async function inChrome() {
  const { openChrome } = await import('./chrome.mjs');
  const path = values.from ? resolve(values.from) : join(folder, 'records');
  if (!values.from) await runOnCpu(path);
  const chrome = await openChrome({ records: dirname(path) });
  try {
    return await chrome.call('test/translate/replay-records.mjs', 'replayFrom', `/records/${basename(path)}`);
  } finally {
    await chrome.close();
  }
}

function summary(classes) {
  const add = (list) => list.reduce((a, b) => a + b, 0);
  const total = add(classes.map(({ runs }) => runs));
  const [step, interpreter, translation] = [0, 1, 2].map((i) => add(classes.map(({ mistakes }) => mistakes[i])));
  const hex = (word) => word.toString(16).padStart(8, '0');
  const describe = ({ name, runs, undefined: absent, helped, withoutRule, mistakes }) => {
    const rules = helped === 0 ? '' : `, ${Math.ceil((100 * helped) / (runs - absent))} % needed help: ${withoutRule.map(hex).join(' ')}`;
    const wrong = add(mistakes) === 0 ? '' : `, MISTAKES: ${mistakes.join(' ')}`;
    return `${name.padEnd(36)} ${String(runs).padStart(8)} runs${wrong}${rules}`;
  };
  const complete = classes.filter(({ helped }) => helped === 0).length;
  const without = classes.filter(({ runs, undefined: absent, helped }) => helped > 0 && helped === runs - absent).length;
  return [
    ...classes.filter(({ mistakes }) => values.list || add(mistakes) > 0).map(describe),
    `${classes.length} classes, ${total} runs. Mistakes: ${step} in single steps, ${interpreter} in the fast loop, ${translation} in translated code.`,
    `${complete} classes have rules for everything, ${classes.length - complete - without} for some instructions, and ${without} for none.`,
  ].join('\n');
}
