// Real terminal and program launcher, a stand-in for the engine and no VS Code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OutputChunk } from '@cauldron/api-client';
import { exitReported, exitReporter, takeRequest } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/page-programs.ts';
import type { Clients, Place } from '../place.ts';
import { Start } from '../terminals/start.ts';
import { HERE } from '../terminals/addresses.ts';
import { Terminals } from '../terminals/index.ts';

const place: Place = { name: 'shop', isEnvironment: true, containerName: 'shop-dev', folder: '/workspaces/shop', home: '/root', isOff: false };

function page(exit: number | Error, lines: string[] = [], { stopped = false, lost = false, lostState = false, waitForInterrupt = false, waitForKeys = false, exec = false } = {}) {
  const commands: string[][] = [];
  const typed: string[] = [];
  const engine = new AbortController();
  const complete = !stopped && !lost && !lostState && !exec;
  const dockerExec = {
    async create(_name: string, { Cmd }: { Cmd: string[] }) {
      if (exit instanceof Error) throw exit;
      commands.push(Cmd);
      return { Id: String(commands.length) };
    },
    async start() {
      let close: () => void;
      let showStatus: () => void;
      const output = new ReadableStream<OutputChunk>({
        async start(controller) {
          const say = (text: string) => controller.enqueue({ stream: 'stdout', data: new TextEncoder().encode(text) });
          close = () => controller.close();
          engine.signal.addEventListener('abort', close);
          showStatus = () => say(`\x1b_${id}:${exit}\x1b\\`);
          for (const text of lines) say(text);
          if (waitForInterrupt) return;
          if (waitForKeys) {
            showStatus();
            await sleep(180);
            say('# \x1b[');
            say('6n');
            return;
          }
          if (complete && commands[0]?.[0] === '/bin/sh') {
            showStatus();
            say('shell only');
          }
          close();
        },
      });
      const input = new WritableStream<Uint8Array>({
        write(bytes) {
          typed.push(new TextDecoder().decode(bytes));
          if (bytes[0] === 3 && waitForInterrupt) {
            showStatus();
            close();
          } else if (waitForKeys && typed.length === 2) close();
        },
      });
      return { input, output };
    },
    async inspect(id: string) {
      if (lost) throw new Error('Could not read the exit status.');
      return { ExitCode: complete && commands[0]?.[0] === '/bin/sh' ? 0 : exit, Pid: Number(id) };
    },
  };
  const containers = {
    async inspect() {
      if (lostState) throw new Error('Could not read the state of the container.');
      return { State: { Running: !stopped } };
    },
  };
  const clients = () => ({ docker: { exec: dockerExec, containers }, cauldron: {}, gone: engine.signal } as unknown as Clients);
  const enter = async () => ({ container: 'shop-1', env: {}, user: 'root', home: '/root', shell: 'sh' });
  const terminals = new Terminals({ clients, place, look: enter, enter, usesProxy: false });
  const id = terminals.starts.prepare('sh web.sh');
  const open = (command = id, reportExit?: ReturnType<typeof exitReporter>) => terminals.start({ profile: HERE, command, reportExit, takeRequest: (take) => take(command), args: [], folder: '', folders: [], variables: async () => ({}), columns: 80, rows: 24, isTask: false, keep: false });
  return { id, commands, typed, starts: terminals.starts, open, engine };
}

test('even before a listener was ready, the last three lines name the fault and nothing from the shell', async () => {
  const { id, commands, starts, open } = page(12, ['earlier\n'.repeat(2000), '1\r\n', '2\r\n\x1b[31', 'mfailed\x1b[0m\r\n']);
  const terminal = open();
  const text = await Array.fromAsync(terminal.output);
  assert.equal(await terminal.ended, 0, 'the shell completed normally');
  assert.equal(text.at(-1), 'shell only');
  assert.deepEqual(await starts.result(id, true), { reason: 'Exit code 12.', lines: '1\n2\nfailed' });
  assert.equal(commands.length, 1);
  assert.doesNotMatch(text.join(''), new RegExp(id));
  assert.equal(starts.take(id), undefined);
});

for (const code of [0, 130, 127]) {
  test(`exit ${code} still leaves a shell, only a failure gets a message`, async () => {
    const { id, commands, starts, open } = page(code, ['note\r\n']);
    const result = starts.result(id, true);
    const terminal = open();
    assert.equal(starts.take(id), undefined, 'only the first terminal runs this command');
    await Array.fromAsync(terminal.output);
    assert.deepEqual(await result, code ? { reason: `Exit code ${code}.`, lines: 'note' } : null);
    assert.equal(commands.length, 1);
  });
}

test('Ctrl+C ends a program without a failure message, even when typed before its prompt', async () => {
  const { id, commands, starts, open } = page(130, ['running'], { waitForInterrupt: true });
  const terminal = open();
  terminal.write('\x03');
  await Array.fromAsync(terminal.output);
  assert.equal(await starts.result(id, true), null);
  assert.equal(commands.length, 1);
});

test('the engine could not create the process', async () => {
  const { id, starts, open } = page(new Error('not enough memory'));
  const terminal = open();
  await assert.rejects(terminal.started, /not enough memory/);
  assert.deepEqual(await starts.result(id, true), { reason: 'not enough memory', lines: '' });
});

test('no terminal was opened, so the command cannot be taken later', async () => {
  const { id, starts } = page(0);
  const request = starts.result(id, true);
  assert.equal(await starts.result(id, false), null);
  assert.equal(await request, null);
  assert.equal(starts.take(id), undefined);
});

test('a stop of the container starts no shell', async () => {
  const { id, starts, commands, open } = page(137, [], { stopped: true });
  const terminal = open();
  await Array.fromAsync(terminal.output);
  assert.equal(await starts.result(id, true), null);
  assert.equal(commands.length, 1);
});

test('when the engine ends, its terminal closes as every other one, without a failure', { timeout: 5_000 }, async () => {
  const { id, starts, open, engine } = page(0, ['serving'], { waitForInterrupt: true, lost: true });
  const terminal = open();
  const text = terminal.output.getReader();
  assert.equal((await text.read()).value, 'serving');
  engine.abort();
  while (!(await text.read()).done);
  assert.equal(await terminal.ended, 0);
  assert.equal(await starts.result(id, true), null);
});

test('a lost exit status is not a success', async () => {
  const { id, starts, open } = page(0, ['checking'], { lost: true });
  const terminal = open();
  await Array.fromAsync(terminal.output);
  await assert.rejects(terminal.ended, /Could not read the exit status/);
  assert.deepEqual(await starts.result(id, true), { reason: 'Could not read the exit status.', lines: 'checking' });
});

test('a lost response after exit 137 does not mean somebody stopped the project', async () => {
  const { id, starts, open } = page(137, ['starting'], { lostState: true });
  const terminal = open();
  await Array.fromAsync(terminal.output);
  await assert.rejects(terminal.ended, /Could not read the state/);
  assert.deepEqual(await starts.result(id, true), { reason: 'Could not read the state of the container.', lines: 'starting' });
});

test('a normal terminal has no second program and reports its own exit status', async () => {
  const { commands, open, starts, id } = page(4, ['ordinary terminal']);
  const terminal = open('ordinary');
  assert.deepEqual(await Array.fromAsync(terminal.output), ['ordinary terminal']);
  assert.equal(await terminal.ended, 4);
  assert.deepEqual(commands, [['ordinary']]);
  assert.equal(await starts.result(id, false), null);
});

test('a command with exit can end the terminal before the shell reports', async () => {
  const { id, starts, open } = page(17, ['one last line'], { exec: true });
  const terminal = open();
  await Array.fromAsync(terminal.output);
  assert.equal(await terminal.ended, 17);
  assert.deepEqual(await starts.result(id, true), { reason: 'Exit code 17.', lines: 'one last line' });
});

test('an ordinary shell keeps its own settings, even one with the same variable name', () => {
  const { id, starts } = page(0);
  const chosen = { CAULDRON_RUN_REQUEST: 'configured by me', OTHER: 'keep' };
  const env = { ...chosen, PATH: '/bin' };
  const take = (key: string) => starts.take(key);
  assert.equal(takeRequest(chosen, env, take), undefined);
  assert.deepEqual(chosen, { CAULDRON_RUN_REQUEST: 'configured by me', OTHER: 'keep' });
  assert.deepEqual(env, { ...chosen, PATH: '/bin' });
  chosen.CAULDRON_RUN_REQUEST = env.CAULDRON_RUN_REQUEST = id;
  assert.equal(takeRequest(chosen, env, take)?.text, 'sh web.sh');
  assert.deepEqual(chosen, { OTHER: 'keep' });
  assert.deepEqual(env, { OTHER: 'keep', PATH: '/bin' });
  assert.equal(takeRequest({ ...chosen }, env, take), undefined);
});

test('a receipt belongs to one launch, not its successor or another program with the same code', async () => {
  const launch = {};
  const first = exitReporter(launch, async () => false);
  assert.equal(exitReported(launch, 7), false);
  assert.equal(await first(7, 'one failure', 'Retry'), false);
  assert.equal(exitReported(launch, 7), true);
  assert.equal(exitReported({}, 7), false, 'same number on a different launch');
  assert.equal(exitReported(launch, 8), false);
  assert.equal(exitReported(launch, { code: 7, message: 'could not start' }), false);
  const second = exitReporter(launch, () => undefined);
  assert.equal(exitReported(launch, 7), false, 'same configuration on the next launch');
  assert.equal(await first(7, 'late answer', 'Retry'), undefined);
  assert.equal(await second(7, 'not delivered', 'Retry'), undefined);
  assert.equal(exitReported(launch, 7), false);
});

for (const again of [true, false]) {
  test(`the process still exits 7 before the answer to Run Again (${again})`, async () => {
    const { id, starts, open } = page(7, ['the end'], { exec: true });
    const launch = {};
    const answer = Promise.withResolvers<boolean>();
    const shown: string[] = [];
    const terminal = open(id, exitReporter(launch, (error, action) => {
      shown.push(error, action);
      return answer.promise;
    }));
    const result = starts.result(id, true);
    await Array.fromAsync(terminal.output);
    assert.equal(await terminal.ended, 7);
    assert.deepEqual(shown, ['“sh web.sh” failed in shop. Exit code 7.\nthe end', 'Run Again']);
    assert.equal(exitReported(launch, 7), true);
    await starts.result(id, false);
    answer.resolve(again);
    assert.equal(await result, again ? 'again' : null);
  });
}

for (const throws of [false, true]) {
  test(`a missing receipt keeps the real status and a usable fallback (throws ${throws})`, async () => {
    const { id, starts, open } = page(7, ['last line'], { exec: true });
    const launch = {};
    const terminal = open(id, exitReporter(launch, () => {
      if (throws) throw new Error('No notification service');
      return undefined;
    }));
    await Array.fromAsync(terminal.output);
    assert.equal(await terminal.ended, 7);
    const why = throws ? ' Could not show the terminal error. No notification service' : '';
    assert.deepEqual(await starts.result(id, true), { reason: 'Exit code 7.' + why, lines: 'last line' });
    assert.equal(exitReported(launch, 7), false);
  });
}

test('a command followed by a shell does not claim that shell’s error', async () => {
  const { id, starts, open } = page(7, ['last line']);
  const launch = {};
  const terminal = open(id, exitReporter(launch, () => assert.fail('no terminal exit to report')));
  await Array.fromAsync(terminal.output);
  assert.equal(await terminal.ended, 0);
  assert.deepEqual(await starts.result(id, true), { reason: 'Exit code 7.', lines: 'last line' });
  assert.equal(exitReported(launch, 7), false);
});

test('keys from the start reach the shell once and after the answer to its cursor query', { timeout: 5_000 }, async () => {
  const { id, starts, open, typed } = page(0, ['starting'], { waitForKeys: true });
  const terminal = open();
  terminal.write('first line\r');
  const text = Array.fromAsync(terminal.output);
  await terminal.started;
  terminal.write('\x1b[1;3R');
  assert.equal((await text).join(''), 'starting# \x1b[6n');
  assert.deepEqual(typed, ['\x1b[1;3R', 'first line\r']);
  assert.equal(await starts.result(id, true), null);
});

test('the local shell keeps its working directory and exports with every possible cut of the report', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'child'));
  const text = 'cd child && export EXAMPLE=kept && echo before && false';
  const [program, ...args] = new Start('job', text).command;
  const result = spawnSync(program!, args, {
    cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    input: 'echo "${PWD##*/} $EXAMPLE"\n', timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'before\n\x1b_job:1\x1b\\child kept\n');
  for (let cut = 0; cut <= result.stdout.length; cut++) {
    const start = new Start('job', text);
    const first = start.output(result.stdout.slice(0, cut), false);
    const rest: string = result.stdout.slice(cut);
    const second: string = first.shell === undefined ? start.output(rest, false).text : rest;
    assert.equal(first.text + second, 'before\nchild kept\n');
    assert.deepEqual(await start.result.promise, { reason: 'Exit code 1.', lines: 'before' });
  }
});

test('the page has taken a command before the terminal is closed, so its result still matters', async () => {
  const { id, starts } = page(7);
  const first = starts.result(id, true);
  const start = starts.take(id)!;
  await starts.result(id, false);
  start.finished(7, false);
  assert.deepEqual(await first, { reason: 'Exit code 7.', lines: '' });
});

test('a command directing output to a file still reports to the terminal only', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'redirect-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const command of ['exec >run.log; false', 'exec >run.log 2>&1; false', 'exec 9>run.log; false', 'set -x; exec >run.log 2>&1; false']) {
    const [program, ...args] = new Start('report', command).command;
    const result = spawnSync(program!, args, {
      cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
      input: 'exit\n', timeout: 5_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(readFileSync(join(home, 'run.log'), 'utf8'), /report/);
    assert.doesNotMatch(result.stderr, /report/);
    assert.equal(result.stdout, '\x1b_report:1\x1b\\');
  }
});
