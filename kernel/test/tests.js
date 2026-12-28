// The kernel tests. They run in Node or in a page in Chrome, and run.mjs starts
// them.
//
// Each test returns a short text with what it measured, or throws.
import { Container } from '../web/container.js';
import { loadPrograms } from '../web/programs.js';
import { Terminal } from '../web/terminal.js';

/** In a page, there is a real terminal, and Chrome presses real keys. */
const inPage = typeof document !== 'undefined';

const SIGINT = 2;
const SIGKILL = 9;
const EXITED = 256; // The status of a program that ended by itself, per 1.

const files = await loadPrograms();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function expect(condition, what) {
  if (!condition) throw new Error(what);
}

/** Waits until `look` returns something true. */
async function until(look, what, timeout = 10_000) {
  const start = performance.now();
  for (;;) {
    const result = await look();
    if (result) return result;
    if (performance.now() - start > timeout) throw new Error(`Timed out: ${typeof what === 'function' ? what() : what}`);
    await sleep(1);
  }
}

const running = new Set();

/** A container and its terminal, with helpers for tests. */
class Session {
  /**
   * With `watchMemory`, `memories` gets the memory of every program. Only for tests
   * that look into it: Chrome cannot free a memory that this page holds on to.
   */
  static async start(args, { watchMemory, ...options } = {}) {
    const session = new Session();
    if (inPage) {
      const screen = document.getElementById('screen');
      screen.replaceWith(screen.cloneNode()); // Without the keys of the last test.
      const element = document.getElementById('screen');
      session.terminal = new Terminal(element, (text) => session.container.type(text));
      element.focus();
    }
    session.output = '';
    session.log = [];
    session.memories = [];
    const decoder = new TextDecoder();
    session.container = await Container.start({
      files,
      args,
      ...options,
      onLog: (text) => session.log.push(text),
      onMemory: watchMemory && ((memory) => session.memories.push(memory)),
      onOutput: (bytes) => {
        session.output += decoder.decode(bytes, { stream: true });
        session.terminal?.write(bytes);
      },
    });
    running.add(session.container);
    session.container.ended.catch((error) => (session.failure = error));
    return session;
  }

  type(text) {
    this.container.type(text);
  }

  /** Presses real keys if possible. run.mjs does it, through Chrome's input system. */
  press(...keys) {
    if (!inPage) {
      const bytes = { Enter: '\r', 'Control+c': '\x03' };
      this.type(keys.map((key) => bytes[key] ?? key).join(''));
      return Promise.resolve();
    }
    pressed = Promise.withResolvers();
    window.pressKeys(JSON.stringify(keys));
    return pressed.promise;
  }

  /** Waits for text in the output, and then forgets everything up to there. */
  async shows(text, timeout) {
    const at = await until(
      () => {
        if (this.failure) throw new Error(`${this.failure.message}\nOutput:\n${this.output}`);
        return this.output.indexOf(text) + 1;
      },
      () => `"${text}" is not in the output:\n${this.output}`,
      timeout,
    );
    const before = this.output.slice(0, at - 1);
    this.output = this.output.slice(at - 1 + text.length);
    return before;
  }

  /** Runs a command in `launch`, and returns what it wrote. */
  async command(line, timeout) {
    this.type(`${line}\r`);
    await this.shows(`${line}\r\n`, timeout);
    return this.shows('$ ', timeout);
  }

  /** The status that process 1 ended with. */
  async status(timeout = 20_000) {
    const status = await Promise.race([this.container.ended, sleep(timeout)]);
    if (status === undefined) throw new Error(`It is still running. Its output:\n${this.output}`);
    return status;
  }
}

/** A container with `launch`, which runs the commands that a test types. */
async function launch(options) {
  const session = await Session.start(['/bin/launch'], options);
  await session.shows('$ ');
  return session;
}

const tests = {
  async 'every call does what it should'() {
    const session = await Session.start(['/bin/calls', 'all', 'with spaces, and ü'], {
      env: ['LANG=C', 'HOME=/home/me'],
    });
    const status = await session.status();
    expect(status === 0, session.output);
    expect(session.output.includes('all checks passed'), session.output);
  },

  async 'programs can use sockets'() {
    const session = await Session.start(['/bin/sockets']);
    const status = await session.status();
    expect(status === 0 && session.output.includes('all checks passed'), session.output);
  },

  async 'programs can fork'() {
    const session = await Session.start(['/bin/forks']);
    const status = await session.status();
    expect(status === 0 && session.output.includes('all checks passed'), `${status}: ${session.output}\n${session.log.join('\n')}`);
  },

  async 'data passes through a pipe between two processes'() {
    const session = await launch();
    const start = performance.now();
    const output = await session.command('produce 20000000 10000 | verify 30000');
    const ms = performance.now() - start;
    expect(output.includes('verified 20000000 bytes from another process'), output);
    // Odd sizes, so that writes have to be split and wrap around in the buffer.
    const odd = await session.command('produce 1000001 777 | cat | cat | verify 1234');
    expect(odd.includes('verified 1000001 bytes'), odd);
    return `20 MB in ${ms.toFixed(0)} ms, including the start of both programs`;
  },

  async 'a waiting read wakes up when data arrives'() {
    const session = await launch();
    session.type('cat | cat\r');
    await session.shows('cat | cat\r\n');
    // Three programs wait: process 1 for its children, the first cat for the
    // terminal and the second one for the pipe.
    await until(async () => (await session.container.count()).asleep === 3, 'three sleeping threads');
    await sleep(300);
    expect((await session.container.count()).asleep === 3, 'They did not stay asleep');
    const times = [];
    for (let round = 0; round < 50; round++) {
      const text = `line ${round}`;
      const start = performance.now();
      session.type(`${text}\r`);
      await session.shows(`${text}\r\n${text}\r\n`); // The echo, and what cat writes.
      times.push(performance.now() - start);
      await until(async () => (await session.container.count()).asleep === 3, 'sleeping again');
    }
    times.sort((a, b) => a - b);
    return `from the page through two sleeping programs and back: ${times[25].toFixed(2)} ms (median of 50)`;
  },

  async 'Ctrl-C stops a program that is stuck in an endless loop'() {
    const session = await launch({ watchMemory: true });
    await session.press('spin', 'Enter');
    await session.shows('counting at ');
    const address = parseInt(await session.shows('\r\n'));
    // The last memory is that of `spin`. The first one belongs to `launch`.
    await until(() => session.memories.length > 1, 'the memory of the program');
    const counter = new Uint32Array(session.memories.at(-1).buffer, address, 1);
    const count = () => Atomics.load(counter, 0);
    const before = count();
    await until(() => count() !== before, 'The program does not run');
    const start = performance.now();
    const keys = session.press('Control+c');
    await session.shows('^C');
    await session.shows(`ended by signal ${SIGINT}]`);
    const ended = performance.now();
    await keys;
    // The container goes on at once.
    const next = await session.command('echo the next command works');
    expect(next.startsWith('the next command works'), next);
    const works = performance.now();
    // Chrome needs longer to really stop the worker.
    let last = count();
    let lastChange = performance.now();
    while (performance.now() - lastChange < 500) {
      await sleep(5);
      if (count() !== last) {
        last = count();
        lastChange = performance.now();
      }
      expect(performance.now() - start < 8000, 'The worker is still running');
    }
    return `After the key press: ${(ended - start).toFixed(0)} ms until the program had ended, ` +
      `${(works - start).toFixed(0)} ms until the next command was done, and ` +
      `${(lastChange - start).toFixed(0)} ms until the worker stopped using the CPU`;
  },

  async 'Ctrl-C stops programs that wait, but not process 1 or other groups'() {
    const session = await launch();
    const started = await session.command('spin &');
    // It writes this whenever it gets to it, before the next prompt or after it.
    await until(() => /counting at \d+\r\n/.test(started + session.output), 'The program in the background does not run');
    session.type('cat | cat | cat\r');
    await session.shows('cat | cat | cat\r\n');
    await until(async () => (await session.container.count()).asleep === 4, 'sleeping programs');
    session.type('\x03');
    const output = await session.shows('$ ');
    expect(output.split(`ended by signal ${SIGINT}`).length === 4, output);
    const { processes } = await session.container.count();
    expect(processes === 2, `${processes} processes are left instead of 2`);
    const next = await session.command('echo ok');
    expect(next.startsWith('ok'), `It does not go on: ${JSON.stringify(next)}`);
  },

  async 'Ctrl-C stops a program that floods the terminal'() {
    const session = await launch();
    session.type('yes this never ends\r');
    await session.shows('this never ends\r\nthis never ends\r\n');
    await sleep(300);
    const start = performance.now();
    session.type('\x03');
    await session.shows(`ended by signal ${SIGINT}]`);
    const ms = performance.now() - start;
    expect((await session.command('echo ok')).startsWith('ok'), 'It does not go on');
    return `${ms.toFixed(0)} ms until the end was on the screen`;
  },

  async 'the terminal edits lines'() {
    const session = await launch();
    session.type('echo wrong\x15echo onf\x7fe two\x7f\x7f\x7fTWO\r');
    await session.shows('\r\n');
    const output = await session.shows('$ ');
    expect(output === 'one TWO\r\n', JSON.stringify(output));
    session.type('cat\rno newline\x04\x04');
    await session.shows('no newlineno newline');
    await session.shows('$ ');
    session.type('\x04');
    expect((await session.status()) === 0, 'Ctrl-D does not end the input');
  },

  async 'a program in Rust can use the same calls'() {
    const session = await launch();
    const output = await session.command('echo one two three | rust-count');
    expect(output === '1 lines, 3 words, 14 bytes\r\n', output);
    const child = await session.command('rust-count /bin/echo four five');
    expect(child === '1 lines, 2 words, 10 bytes\r\n', child);
  },

  async 'a broken program does not harm the others'() {
    const session = await launch();
    const output = await session.command('unknown-call');
    expect(output.includes('ended with status 127'), output);
    // It comes from the program's worker, and can be later than the output.
    await until(() => session.log[0]?.includes('unknown_call'), () => `The log does not say why: ${session.log}`);
    expect((await session.command('echo ok')).startsWith('ok'), 'It does not go on');
  },

  async 'a fork that would copy for minutes keeps nobody busy'() {
    const session = await launch();
    const output = await session.command('copies', 20_000);
    const time = output.match(/ended after (\d+) ms/)?.[1];
    expect(time, `It cannot be killed: ${output}`);
    // The child has to end as well.
    await until(async () => (await session.container.count()).processes === 1, 'the end of the child');
    // The end of process 1 is the end of all others, wherever they are.
    const alone = await Session.start(['/bin/copies', 'fork']);
    await alone.shows('forking');
    await sleep(300);
    const start = performance.now();
    await alone.container.kill(1, SIGKILL);
    await alone.status();
    return `${time} ms after its parent, and ${(performance.now() - start).toFixed(0)} ms with the container`;
  },

  async 'a fork without room for the copy fails in the parent'() {
    const session = await launch();
    // The worker refuses the list, as it does when the browser gives no memory. No child is left that a signal has ended.
    const output = await session.command('copies fork');
    expect(output.includes('fork said -12'), `It does not say ENOMEM: ${output}`);
    await until(async () => (await session.container.count()).processes === 1, 'the end of the child');
    expect((await session.command('echo ok')).startsWith('ok'), 'It does not go on');
  },

  async 'a program can run out of stack during a call'() {
    const session = await launch();
    let output;
    // The second time, the browser has optimized the kernel's code.
    for (let round = 0; round < 2; round++) {
      output = await session.command('deep', 60_000);
      expect(output.includes('programs ran out of stack'), output);
    }
    const { locked } = await session.container.count();
    expect(locked === 0, 'A lock is still held');
    expect((await session.command('echo ok | cat')).startsWith('ok'), 'It does not go on');
    return output.trim();
  },

  async 'many programs can run one after the other'() {
    const session = await launch();
    const output = await session.command('churn 2000 1', 60_000);
    const one = output.match(/(\d+) us each/);
    expect(one, output);
    const four = (await session.command('churn 2000 4', 60_000)).match(/(\d+) us each/);
    expect(four, 'It does not work with 4 at the same time');
    return `${one[1]} us to start a program and wait for it, ${four[1]} us with 4 at the same time`;
  },

  async 'programs can be killed at any moment'() {
    const session = await launch();
    // Process 1 clears away what is left before it shows the next prompt.
    const settled = () => until(async () => {
      await session.command('');
      const count = await session.container.count();
      return count.processes === 1 && count;
    }, 'the end of all programs');
    await session.command('storm 1', 30_000);
    const before = await settled();
    let inside = 0;
    let outside = 0;
    // Chrome needs two seconds to stop a program that calculates, and until then it keeps its memory.
    const isEnough = () => inside > 100 && outside > (inPage ? 10 : 50);
    // On a busy PC, one round is not enough.
    for (let round = 0; round < 6 && !isEnough(); round++) {
      const output = await session.command('storm 12', 60_000);
      expect(output.includes('all killed programs left the kernel intact'), `${output}\n${session.log.join('\n')}`);
      const after = await settled();
      expect(after.locked === 0, 'A lock is still held');
      expect(after.heap === before.heap, `The kernel lost ${after.heap - before.heap} bytes`);
      inside = after.stoppedInside - before.stoppedInside;
      outside = after.stoppedOutside - before.stoppedOutside;
    }
    expect(isEnough(), `Not enough of both: ${inside} inside, ${outside} outside`);
    return `killed ${inside} programs during a call and ${outside} in their own code`;
  },

  async 'programs do not notice that the machine was saved'() {
    const session = await Session.start(['/bin/pauses']);
    await session.shows('everybody waits');
    const moments = [];
    for (let i = 0; i < 100; i++) {
      moments.push(await session.container.save());
      await sleep(20);
    }
    session.type('go on\r');
    await session.shows('typed: go on');
    await session.shows('from the interrupted write: 100000 bytes');
    expect((await session.status()) === 0, `Wrong status of ${session.output}`);
    const pauses = moments.map(({ pause }) => pause).sort((a, b) => a - b);
    return `stopped for ${pauses[50].toFixed(1)} ms to save ${(moments[0].size / 1e6).toFixed(1)} MB`;
  },

  async 'the host can kill process 1'() {
    // The second one waits for the child of a vfork, which has borrowed its only thread.
    for (const [args, text] of [[['/bin/spin'], 'counting'], [['/bin/forks', 'hang'], 'hanging']]) {
      const session = await Session.start(args);
      await session.shows(text);
      expect(await session.container.kill(1, SIGKILL), 'There is no process 1');
      expect((await session.status()) === SIGKILL, `Wrong status of ${args[0]}`);
    }
  },
};

/** Resolved once Chrome has pressed the keys of `Session.press`. */
let pressed;

globalThis.kernelTests = {
  /** For bench.mjs: runs `bench` with some arguments, and returns the numbers. */
  async bench(args) {
    const session = await Session.start(['/bin/bench', ...args]);
    const status = await session.status(60_000);
    session.container.stop();
    if (status !== 0) throw new Error(`bench ${args.join(' ')}: status ${status}\n${session.output}`);
    return session.output.match(/[\d.]+/g).map(Number);
  },
  /** For try.mjs: types some lines, and returns everything there is to see. */
  async try(lines, ms) {
    const session = await launch();
    const output = [];
    for (const line of lines) {
      session.type(line);
      const end = performance.now() + ms;
      await until(() => session.output.endsWith('$ ') || performance.now() > end, '');
      output.push(session.output);
      session.output = '';
    }
    const count = await Promise.race([session.container.count(), sleep(500)]);
    return { output: output.join(''), log: session.log, failure: session.failure?.message, count: count ?? 'no answer' };
  },
  names: Object.keys(tests),
  keysPressed: () => pressed.resolve(),
  async run(name) {
    const start = performance.now();
    let detail;
    let error;
    try {
      detail = await tests[name]();
    } catch (thrown) {
      error = thrown.message;
    }
    for (const container of running) container.stop();
    running.clear();
    return { detail, error, ms: performance.now() - start };
  },
};
