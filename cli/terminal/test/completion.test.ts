// Presses Tab after `cauldron` and `docker`, with stand-in.sh as the command that knows the answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { Files } from './container.ts';
import { open } from './open.ts';
import type { Screen } from './screen.ts';

const TAB = '\t';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_E = '\x05';
const CTRL_U = '\x15';
const PROMPT = 'cauldron ~ # ';

const empty = { content: Buffer.from('') };
const files: Files = {
  '/opt/cauldron/bin/cauldron': { content: readFileSync(new URL('./stand-in.sh', import.meta.url)), mode: 0o755 },
  '/root/one.yaml': empty,
  '/root/one.txt': empty,
  '/root/other/two.yml': empty,
};

let screen: Screen;
before(async () => {
  screen = await open(files);
  await screen.prompt();
});
after(() => screen.stop());
beforeEach(() => type(CTRL_U, ''));

/** Types this, and waits until the line is that. */
async function type(keys: string, line: string, seconds?: number): Promise<void> {
  screen.type(keys);
  await screen.until((screen) => screen.line === PROMPT + line, `the line ${JSON.stringify(line)}`, seconds);
}
/** Types something with Tab, checks what becomes of it, and empties the line. */
async function completes(typed: string, line: string): Promise<void> {
  await type(typed + TAB, line);
  await type(CTRL_U, '');
}
/** Presses Tab twice, and returns the list that appears. */
async function list(typed: string): Promise<string[]> {
  await type(typed, typed);
  const above = screen.lines.length;
  screen.type(TAB + TAB);
  await screen.until(({ lines, line }) => lines.length > above && line === PROMPT + typed, 'the list');
  const lines = screen.lines.slice(above, -1);
  await type(CTRL_U, '');
  return lines;
}
/** What the command was asked for the last time. */
async function asked(): Promise<string> {
  return Buffer.from(await screen.read('/tmp/asked')).toString().trimEnd().split('\n').at(-1)!;
}

test('commands and paths, as in BusyBox', async () => {
  await completes('cauld', 'cauldron ');
  await completes('cat /etc/pas', 'cat /etc/passwd ');
  await completes('cat oth', 'cat other/');
});

test('asks the command, by all of its names', async () => {
  await completes('cauldron ps --f', 'cauldron ps --filter ');
  assert.equal(await asked(), '<ps><--f>');
  await completes('docker p', 'docker ps ');
  assert.equal(await asked(), '<p>');
  await completes('/usr/bin/docker p', '/usr/bin/docker ps ');
  await completes('true && docker-compose  ps  --f', 'true && docker-compose  ps  --filter ');
  assert.equal(await asked(), '<ps><--f>');
});

test('lists the suggestions', async () => {
  assert.deepEqual(await list('cauldron '), ['ps       rename   restart  run']);
  assert.equal(await asked(), '<>');
  assert.deepEqual(await list('cauldron order '), ['zebra  ant']);
  // The part that all have in common comes first.
  await completes('cauldron r', 'cauldron r');
  await completes('cauldron re', 'cauldron re');
  await completes('cauldron ren', 'cauldron rename ');
});

test('puts no space where the word can go on', async () => {
  await completes('cauldron run al', 'cauldron run alpine');
  await completes('cauldron run b', 'cauldron run busybox');
});

test('completes the value after =', async () => {
  await completes('cauldron ps --format=j', 'cauldron ps --format=json ');
  assert.equal(await asked(), '<ps><--format=j>');
});

test('quotes what the shell would read in another way', async () => {
  await completes('cauldron words a', 'cauldron words a\\ b ');
});

test('completes files if the command says so, or knows nothing', async () => {
  await completes('cauldron files oth', 'cauldron files other/');
  await completes('cauldron odd oth', 'cauldron odd other/');
  await completes('cauldron ps oth', 'cauldron ps oth');
  await completes('cauldron error oth', 'cauldron error oth');
  // Always after < and >
  await completes('cauldron ps > oth', 'cauldron ps > other/');
});

test('completes some files', async () => {
  await completes('cauldron compose one', 'cauldron compose one.yaml ');
  assert.deepEqual(await list('cauldron compose o'), ['one.yaml  other/']);
  await completes('cauldron folder o', 'cauldron folder other/');
});

test('gives the command the variables that are exported', async () => {
  await screen.run('COLOR=red; export COLOR; COLOR=blue');
  await completes('cauldron p', 'cauldron ps ');
  assert.equal(await asked(), '<p> blue');
  await screen.run('unset COLOR');
});

test('does not wait forever', async () => {
  await type('cauldron slow x', 'cauldron slow x');
  let start = performance.now();
  // What somebody types in the meantime is not lost.
  await type(`${TAB}yz`, 'cauldron slow xyz');
  assert.ok(performance.now() - start > 1900);
  // Nor for the rest of an answer.
  await type(CTRL_U, '');
  await type(`cauldron half o${TAB}n`, 'cauldron half on');

  await type(CTRL_U, '');
  await type('cauldron slow x', 'cauldron slow x');
  start = performance.now();
  screen.type(TAB);
  screen.type(CTRL_C);
  await type('y', 'cauldron slow xy');
  assert.ok(performance.now() - start < 1500);
  await type(CTRL_U, '');
});

test('takes every key that comes while the command thinks', async () => {
  await type('cauldron slow xz', 'cauldron slow xz');
  // Twice to the left, a letter, where the terminal says that the cursor is, and more letters.
  await type(`${TAB}\x1b[D\x1b[Dw\x1b[4;14R123456789`, 'cauldron slow w123456789');
  await type(`${CTRL_E}${CTRL_U}`, '');
});

test('what comes after Enter is not for the line', async () => {
  const above = screen.lines.length;
  screen.type(`cauldron ps --f${TAB}; cat\nfor cat\n`);
  await screen.until(({ lines }) => lines.at(-1) === 'for cat', 'the output of cat');
  await type(CTRL_D, '');
  assert.deepEqual(screen.lines.slice(above, -1), ['/usr/bin/cauldron: ps --filter', 'for cat']);
});

test('is there at once', async () => {
  const times: number[] = [];
  for (let i = 0; i < 9; i++) {
    await type('cauldron ps --f', 'cauldron ps --f');
    const start = performance.now();
    await type(TAB, 'cauldron ps --filter ');
    times.push(performance.now() - start);
    await type(CTRL_U, '');
  }
  const median = times.sort((a, b) => a - b)[4];
  console.log(`An answer needs ${median.toFixed(0)} ms, with a shell script as the command.`);
  assert.ok(median < 500);
});
