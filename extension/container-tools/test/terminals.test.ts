// What a terminal does before its program runs, while it runs, and at its end.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OutputChunk, Session } from '@cauldron/api-client';
import { TerminalSession, type Program, type Waiting } from '../terminals/session.ts';

const sleep = (time: number) => new Promise((resolve) => setTimeout(resolve, time));
const bytes = (text: string) => new TextEncoder().encode(text);
const waiting: Waiting = { text: 'The shell opens here as soon as shop runs.' };

/** A program that only does what a test tells it. */
class Shell implements Program {
  title = 'shop';
  readonly calls: string[] = [];
  input = new WritableStream<Uint8Array>({ write: (data) => void this.calls.push(`input ${JSON.stringify(new TextDecoder().decode(data))}`) });
  readonly #output = new TransformStream<OutputChunk, OutputChunk>();
  readonly #writer = this.#output.writable.getWriter();
  readonly #delay: number;
  readonly #problem: string | undefined;
  code: number | null = 0;

  constructor({ delay = 0, problem }: { delay?: number; problem?: string } = {}) {
    this.#delay = delay;
    this.#problem = problem;
  }

  async start({ width, height }: { width: number; height: number }, signal: AbortSignal): Promise<Session> {
    this.calls.push(`start ${width}x${height}`);
    await sleep(this.#delay);
    signal.throwIfAborted();
    if (this.#problem) throw new Error(this.#problem);
    signal.addEventListener('abort', () => this.#writer.abort(signal.reason).catch(() => {}));
    return { input: this.input, output: this.#output.readable };
  }

  print = (text: string) => this.#writer.write({ stream: 'stdout', data: bytes(text) });
  end = () => this.#writer.close();
  pid = async () => 42;
  folder = () => '/workspaces/shop';
  exitCode = async () => this.code;
  resize = async ({ width, height }: { width: number; height: number }) => void this.calls.push(`resize ${width}x${height}`);
  signal = async (name: string) => void this.calls.push(name);
  close = async () => void this.calls.push('close');
}

/** Reads the screen until the end. */
async function screen({ output }: TerminalSession): Promise<string> {
  let text = '';
  for await (const part of output) text += part;
  return text;
}

test('a program that is there at once has the terminal for itself', async () => {
  const shell = new Shell();
  const terminal = new TerminalSession(shell, { width: 80, height: 24 }, undefined, waiting);
  void shell.print('# ').then(shell.end);
  assert.deepEqual(await terminal.started, { pid: 42, folder: '/workspaces/shop', title: 'shop' });
  assert.equal(await screen(terminal), '# ');
  assert.equal(await terminal.ended, 0);
});

test('until it is there, the terminal says what it waits for, and then nothing of it is left', async () => {
  const shell = new Shell({ delay: 500 });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 }, undefined, waiting);
  void shell.print('# ').then(shell.end);
  assert.equal(await screen(terminal), `\x1b[2m${waiting.text}\x1b[22m\r\x1b[2K# `);
});

test('what somebody types before the prompt comes after it', async () => {
  const shell = new Shell({ delay: 50 });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  terminal.write('ls\r');
  await sleep(100);
  assert.deepEqual(shell.calls, ['start 80x24'], 'the shell has not said anything yet');
  await shell.print('# ');
  await sleep(20);
  assert.deepEqual(shell.calls, ['start 80x24'], 'it still draws its prompt');
  await terminal.started;
  await sleep(20);
  assert.deepEqual(shell.calls, ['start 80x24', 'input "ls\\r"']);
  await shell.end();
  await text;
});

test('a shell gets its first cursor report apart from the line typed while it opens', async () => {
  const shell = new Shell();
  // Looking up the process can take longer than the shell takes to draw its prompt.
  shell.pid = async () => {
    await sleep(120);
    return 42;
  };
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  // VS Code holds both the keyboard and the terminal's own replies until it knows the process.
  const send = (data: string) => terminal.started.then(() => terminal.write(data));
  const key = send('e');
  await shell.print('# \x1b[');
  await shell.print('6n');
  await key;
  // The page can take longer than that again to parse the shell's request.
  await sleep(120);
  await Promise.all([send('\x1b[1;3R'), send('cho one\r')]);
  await sleep(0);
  assert.deepEqual(shell.calls, ['start 80x24', 'input "\\u001b[1;3R"']);
  await sleep(150);
  assert.deepEqual(shell.calls.slice(2), ['input "e"', 'input "cho one\\r"']);
  await shell.end();
  await text;
});

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const delay of [1900, 3000, 7000]) {
  test(`the first prompt after ${delay} ms still has time for its answer`, async ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const advance = async (ms: number) => {
      mock.timers.tick(ms);
      await nextTurn();
    };
    const shell = new Shell();
    const terminal = new TerminalSession(shell, { width: 80, height: 24 });
    const text = screen(terminal);
    terminal.write('e');
    await nextTurn();
    await advance(0);
    await advance(delay);
    // A program that says nothing must still get its input.
    const early = delay > 2000 ? ['input "e"'] : [];
    assert.deepEqual(shell.calls.slice(1), early);
    await shell.print('# \x1b[6n');
    await advance(0);
    await advance(150);
    terminal.write('\x1b[1;3R');
    terminal.write('cho one\r');
    await advance(0);
    assert.deepEqual(shell.calls.slice(1), [...early, 'input "\\u001b[1;3R"']);
    await advance(100);
    assert.deepEqual(shell.calls.slice(-1), ['input "cho one\\r"']);
    assert.equal(shell.calls.filter((call) => call === 'input "e"').length, 1);
    await shell.end();
    await text;
  });
}

test('a shell can ask for the cursor long after a welcome line', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const shell = new Shell();
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  await nextTurn();
  mock.timers.tick(0);
  await shell.print('Welcome\r\n');
  await nextTurn();
  mock.timers.tick(3000);
  await terminal.started;
  await shell.print('# \x1b[6n');
  await nextTurn();
  terminal.write('\x1b[2;3R');
  terminal.write('echo one\r');
  await nextTurn();
  assert.deepEqual(shell.calls.slice(1), ['input "\\u001b[2;3R"']);
  mock.timers.tick(100);
  await nextTurn();
  assert.deepEqual(shell.calls.slice(2), ['input "echo one\\r"']);
  await shell.end();
  await text;
});

test('a cursor reply already sent by the page can wait in the input stream', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const shell = new Shell();
  const sent = Promise.withResolvers<void>();
  const received: string[] = [];
  shell.input = new WritableStream({
    write(data) {
      received.push(new TextDecoder().decode(data));
      if (received.length === 1) return sent.promise;
    },
  });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  await nextTurn();
  mock.timers.tick(0);
  await shell.print('# \x1b[6n');
  await nextTurn();
  mock.timers.tick(100);
  await terminal.started;
  terminal.write('\x1b[1;3R');
  terminal.write('echo one\r');
  await nextTurn();
  mock.timers.tick(3000);
  await nextTurn();
  sent.resolve();
  await nextTurn();
  assert.deepEqual(received, ['\x1b[1;3R']);
  mock.timers.tick(100);
  await nextTurn();
  assert.deepEqual(received, ['\x1b[1;3R', 'echo one\r']);
  await shell.end();
  await text;
});

test('VS Code can send a cursor reply only after the process is known', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const shell = new Shell();
  const pid = Promise.withResolvers<number>();
  shell.pid = () => pid.promise;
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  void terminal.started.then(() => terminal.write('ls\r'));
  await nextTurn();
  mock.timers.tick(0);
  await shell.print('# \x1b[6n');
  void terminal.started.then(() => terminal.write('\x1b[1;3R'));
  await nextTurn();
  mock.timers.tick(3000);
  await nextTurn();
  pid.resolve(42);
  await nextTurn();
  assert.deepEqual(shell.calls.slice(1), ['input "\\u001b[1;3R"']);
  mock.timers.tick(100);
  await nextTurn();
  assert.deepEqual(shell.calls.slice(2), ['input "ls\\r"']);
  await shell.end();
  await text;
});

for (const prompt of ['', '# \x1b[6n']) {
  test(`a program ${prompt ? 'that gets no cursor reply' : 'that never says anything'} gets input after two seconds`, async ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const shell = new Shell();
    const terminal = new TerminalSession(shell, { width: 80, height: 24 });
    const text = screen(terminal);
    terminal.write('x');
    await nextTurn();
    mock.timers.tick(0);
    await nextTurn();
    if (prompt) await shell.print(prompt);
    await nextTurn();
    mock.timers.tick(1999);
    await nextTurn();
    assert.deepEqual(shell.calls.slice(1), []);
    mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(shell.calls.slice(1), ['input "x"']);
    await shell.end();
    await text;
  });
}

test('what somebody types before a program can hear it waits for its prompt, without Enter', async () => {
  const isReady = Promise.withResolvers<void>();
  const shell = Object.assign(new Shell(), { isReady: isReady.promise });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  terminal.write('fix the \x1b[Atests\r');
  terminal.write('\x1bP>|xterm.js(6.1.0)\x1b\\');
  await shell.print('\x1b]0;Claude Code, a long title\x07\x1b[?25l');
  await terminal.started;
  await sleep(20);
  const answered = ['start 80x24', 'input "\\u001bP>|xterm.js(6.1.0)\\u001b\\\\"'];
  assert.deepEqual(shell.calls, answered, 'only what the terminal says by itself');
  await shell.print('Do you trust this folder?');
  await sleep(0);
  terminal.write('y');
  isReady.resolve();
  await sleep(20);
  assert.deepEqual(shell.calls, [...answered, 'input "y"', 'input "fix the tests"']);
  await shell.end();
  await text;
});

test('the program gets the newest size, and signals', async () => {
  const shell = new Shell({ delay: 50 });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  await sleep(10);
  terminal.resize(120, 30);
  void shell.print('# ');
  await terminal.started;
  terminal.resize(100, 20);
  terminal.signal('SIGINT');
  assert.deepEqual(shell.calls, ['start 80x24', 'resize 120x30', 'resize 100x20', 'SIGINT']);
  terminal.close();
  assert.equal(shell.calls.at(-1), 'close');
});

test('it knows how the program has ended', async () => {
  const shell = new Shell();
  shell.code = 3;
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  void shell.print('bye').then(shell.end);
  assert.equal(await screen(terminal), 'bye');
  assert.equal(await terminal.ended, 3);
});

function restartingShell() {
  const [first, second] = [new Shell(), new Shell()];
  const back = Promise.withResolvers<void>();
  let now = first;
  const shell: Program = {
    title: 'shop',
    start: (size, signal) => now.start(size, signal),
    pid: () => now.pid(),
    folder: () => '/',
    exitCode: async () => 0,
    resize: (size) => now.resize(size),
    signal: (name) => now.signal(name),
    close: () => now.close(),
    pause: async () => (now === first ? ((now = second), { text: 'shop has stopped.', ready: back.promise }) : undefined),
  };
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  return { first, second, back, terminal };
}

test('a shell whose container stops begins again with it, and what was typed in between goes to the new one', async () => {
  const { first, second, back, terminal } = restartingShell();
  const text = screen(terminal);
  await first.print('# ');
  await terminal.started;
  terminal.write('a');
  await sleep(20);
  await first.end();
  await sleep(20);
  terminal.write('ls\r');
  terminal.resize(100, 20);
  back.resolve();
  await second.print('$ ');
  await sleep(200);
  assert.deepEqual(first.calls, ['start 80x24', 'input "a"']);
  assert.deepEqual(second.calls, ['start 100x20', 'input "ls\\r"']);
  await second.end();
  assert.match(await text, /^# [^]*\r\n\x1b\[2mshop has stopped\.\x1b\[22m\r\x1b\[2K\$ $/);
  assert.equal(await terminal.ended, 0);
});

async function typeDuringRestart(prompt: string, next: string) {
  const { first, second, back, terminal } = restartingShell();
  const reader = terminal.output.getReader();
  await first.print(prompt);
  assert.equal((await reader.read()).value, prompt);
  await terminal.started;
  await first.end();
  assert.match((await reader.read()).value!, /shop has stopped/);
  terminal.write('ls\r');
  const stillLocked = first.input.locked;
  back.resolve();
  await reader.read(); // The notice disappears.
  await second.print(next);
  assert.equal((await reader.read()).value, next);
  return { first, second, terminal, reader, stillLocked };
}

test('the next shell gets keys typed as soon as the previous one says it stopped', async () => {
  const { first, second, terminal, reader, stillLocked } = await typeDuringRestart('# ', '$ ');
  await sleep(150);
  assert.deepEqual(first.calls, ['start 80x24']);
  assert.deepEqual(second.calls, ['start 80x24', 'input "ls\\r"']);
  await second.end();
  assert.equal((await reader.read()).done, true);
  assert.equal(stillLocked, false, 'the old shell has let go of the keyboard');
  assert.equal(await terminal.ended, 0);
});

test('a new shell gets its own cursor report when the old shell stopped before its answer', async () => {
  const { first, second, terminal, reader, stillLocked } = await typeDuringRestart('# \x1b[6n', '$ \x1b[5n\x1b[?6n');
  terminal.write('\x1b[0n');
  terminal.write('\x1b[?1;3R');
  await sleep(0);
  assert.deepEqual(first.calls, ['start 80x24']);
  assert.deepEqual(second.calls, ['start 80x24', 'input "\\u001b[0n"', 'input "\\u001b[?1;3R"']);
  await sleep(150);
  assert.deepEqual(second.calls.slice(3), ['input "ls\\r"']);
  await second.end();
  assert.equal((await reader.read()).done, true);
  assert.equal(stillLocked, false, 'the old shell has let go of the keyboard');
  assert.equal(await terminal.ended, 0);
});

for (const reply of [false, true]) {
  const name = reply ? 'the old cursor reply cannot unlock the new writer' : 'a new shell gets only the keys the previous one did not take';
  test(name, async ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { first, second, back, terminal } = restartingShell();
    const release = Promise.withResolvers<void>();
    first.input = new WritableStream({
      write(data) {
        first.calls.push(new TextDecoder().decode(data));
        return release.promise;
      },
    });
    const text = screen(terminal);
    await nextTurn();
    mock.timers.tick(0);
    await first.print(reply ? '# \x1b[6n' : '# ');
    await nextTurn();
    mock.timers.tick(100);
    await terminal.started;
    const sent = reply ? '\x1b[1;3R' : 'a';
    terminal.write(sent);
    terminal.write('b');
    await nextTurn();
    await first.end();
    await nextTurn();
    try {
      assert.equal(first.input.locked, false);
      if (reply) terminal.write('\x1b[1;6R'); // Ctrl+Shift+F3 at the pause.
      terminal.write('cd\r');
      back.resolve();
      await nextTurn();
      mock.timers.tick(0);
      await second.print('$ \x1b[6n');
      await nextTurn();
      assert.equal(second.input.locked, true);
      if (reply) {
        // The old reply completes while the new shell is waiting for its own.
        release.resolve();
        await nextTurn();
        mock.timers.tick(100);
        await nextTurn();
        assert.equal(second.input.locked, true);
        assert.deepEqual(second.calls, ['start 80x24']);
      }
      terminal.write('\x1b[1;3R');
      await nextTurn();
      mock.timers.tick(100);
      await nextTurn();
      assert.deepEqual(first.calls, ['start 80x24', sent]);
      const paused = reply ? ['input "\\u001b[1;6R"'] : [];
      assert.deepEqual(second.calls, ['start 80x24', 'input "\\u001b[1;3R"', 'input "b"', ...paused, 'input "cd\\r"']);
    } finally {
      release.resolve();
    }
    await second.end();
    await text;
  });
}

for (const pending of ['pid', 'write']) {
  test(`a stopped shell can close while its ${pending} is still pending`, async () => {
    const { first, back, terminal } = restartingShell();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = () => {
      waiting.resolve();
      return release.promise;
    };
    if (pending === 'pid') first.pid = () => hold().then(() => 42);
    else first.input = new WritableStream({ write: hold });
    let closed = false;
    const text = screen(terminal).then(() => closed = true);
    await first.print('# ');
    terminal.write('x');
    await waiting.promise;
    await first.end();
    await nextTurn();
    back.reject(new Error('shop was removed'));
    await nextTurn();
    try {
      assert.equal(closed, true);
      assert.equal(first.input.locked, false);
    } finally {
      release.resolve();
      await text;
    }
    assert.equal(await terminal.ended, 0);
  });
}

test('if its container never comes back, the shell has ended', async () => {
  const shell = Object.assign(new Shell(), { pause: async () => ({ text: 'shop has stopped.', ready: Promise.reject(new Error('shop was removed')) }) });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  void shell.print('# ').then(shell.end);
  await screen(terminal);
  assert.equal(await terminal.ended, 0);
});

test('a program that cannot start says why', async () => {
  const terminal = new TerminalSession(new Shell({ problem: 'There is no such container: shop' }), { width: 80, height: 24 });
  await assert.rejects(terminal.started, /There is no such container: shop/);
  await assert.rejects(terminal.ended);
  assert.equal(await screen(terminal), '');
});

test('a program that ends before it has begun says why, because the terminal closes', async () => {
  const shell = new Shell();
  shell.code = 127;
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  void shell.print('Cauldron cannot start this program: no worker\r\n').then(shell.end);
  await screen(terminal);
  await assert.rejects(terminal.started, /^Error: Cauldron cannot start this program: no worker$/);
});

test('on a busy computer, too, and then after the start', async () => {
  const shell = new Shell();
  shell.code = 127;
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  await shell.print('Cauldron cannot start this program: no worker\r\n');
  await terminal.started;
  await shell.end();
  await text;
  await assert.rejects(terminal.ended, { message: 'Cauldron cannot start this program: no worker', code: 127 });
});

test('the last command of a shell can have the same code', async () => {
  const shell = new Shell();
  shell.code = 127;
  const terminal = new TerminalSession(shell, { width: 80, height: 24 });
  const text = screen(terminal);
  await shell.print('# ');
  await terminal.started;
  terminal.write('nothing\r');
  await shell.end();
  await text;
  assert.equal(await terminal.ended, 127);
});

test('somebody can close it before the program is there', async () => {
  const shell = new Shell({ delay: 100 });
  const terminal = new TerminalSession(shell, { width: 80, height: 24 }, undefined, waiting);
  terminal.close();
  await assert.rejects(terminal.started);
  assert.equal(await screen(terminal), '');
});

test('it ends together with the engine', async () => {
  const engine = new AbortController();
  const shell = new Shell();
  const terminal = new TerminalSession(shell, { width: 80, height: 24 }, engine.signal);
  const text = screen(terminal);
  void shell.print('# ');
  await terminal.started;
  engine.abort();
  // With a number as its code, the editor takes an error for the reason why the program could not start.
  await assert.rejects(terminal.ended, (error: Error & { code?: unknown }) => typeof error.code !== 'number');
  assert.equal(await text, '# ');
  assert.ok(!shell.calls.includes('close'), 'there is nobody left to tell');
});
