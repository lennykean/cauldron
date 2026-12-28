// How --strace joins the calls of all threads into the lines of `strace -f`. The lines in
// these tests have the form that strace 7.2 writes. How single calls look is in
// strace.test.ts. To run only this: node --test machine/test/strace-log.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TraceLog } from '../src/strace.ts';
import { CALLS, Log, Thread, trap } from './strace/program.ts';

const ENOENT = -2;
const ENOSYS = -38;

const SIGCHLD = 17;
const CLONE_VFORK = 0x4111;

/** Waits until something is true, because the log does some things by itself after a while. */
async function until(what: () => boolean): Promise<void> {
  for (let tries = 0; !what(); tries++) {
    if (tries === 500) throw new Error('This never happened');
    await sleep(20);
  }
}

test('one thread: every call is a line', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  thread.call('openat', [-100, '/etc/hosts', 0o2000000, 0], 3);
  thread.call('read', [3, 0x3_0000, 4096], () => {
    new Uint8Array(thread.memory.buffer).set(new TextEncoder().encode('127.0.0.1\tlocalhost\n'), 0x3_0000);
    return 20n;
  });
  thread.call('close', [3]);
  thread.call('openat', [-100, '/a/file/that/is/not/there', 0, 0], ENOENT);
  thread.report('mmap', [0, 8192, 3, 0x22, -1, 0], 0x1000_0000);
  assert.deepEqual(log.take(), [
    'openat(AT_FDCWD, "/etc/hosts", O_RDONLY|O_CLOEXEC) = 3',
    'read(3, "127.0.0.1\\tlocalhost\\n", 4096) = 20',
    'close(3)                                = 0',
    'openat(AT_FDCWD, "/a/file/that/is/not/there", O_RDONLY) = -1 ENOENT (No such file or directory)',
    'mmap(NULL, 8192, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0) = 0x10000000',
  ]);
});

test('a call is cut in two when something else happens before it ends', () => {
  const log = new Log();
  const [one, two] = [new Thread(7, log.receive), new Thread(8, log.receive)];
  one.call('getpid', [], 7);
  one.call('read', [0, 0x3_0000, 100], () => {
    two.call('getpid', [], 8);
    two.call('write', [1, 'hello', 5], 5);
    return 0n;
  });
  // Before the first call of the second thread, there was nobody else.
  assert.deepEqual(log.take(), [
    'getpid()                                = 7',
    'read(0 <unfinished ...>',
    'strace: Process 8 attached',
    '[pid     8] getpid()                    = 8',
    '[pid     8] write(1, "hello", 5)        = 5',
    '[pid     7] <... read resumed>, "", 100) = 0',
  ]);
});

test('the end of a thread', () => {
  const log = new Log();
  const [one, two] = [new Thread(7, log.receive), new Thread(8, log.receive)];
  const end = (thread: Thread, ...call: Parameters<Thread['call']>) => {
    assert.throws(() => thread.call(call[0], call[1], trap), WebAssembly.RuntimeError);
  };
  one.call('wait4', [-1, 0x3_0000, 0, 0], () => {
    end(two, 'exit_group', [3]);
    one.view.setInt32(0x3_0000, 3 << 8, true);
    return 8n;
  });
  end(one, 'exit_group', [0]);
  assert.deepEqual(log.take(), [
    'wait4(-1 <unfinished ...>',
    'strace: Process 8 attached',
    '[pid     8] exit_group(3)               = ?',
    '[pid     8] +++ exited with 3 +++',
    '<... wait4 resumed>, [{WIFEXITED(s) && WEXITSTATUS(s) == 3}], 0, NULL) = 8',
    'exit_group(0)                           = ?',
    '+++ exited with 0 +++',
  ]);
});

test('threads that somebody else ends in the middle of a call', () => {
  const log = new Log();
  const threads = [7, 8, 9, 10].map((pid) => new Thread(pid, log.receive));
  const [one, waits, reads, unlucky] = threads;
  const inside = (thread: Thread, name: 'futex' | 'read' | 'exit_group', args: number[], next: () => void) =>
    assert.throws(() => thread.call(name, args, () => (next(), trap())), WebAssembly.RuntimeError);
  one.call('getpid', [], 7);
  inside(waits, 'futex', [0x3_0000, 128, 2, 0], () => {
    inside(reads, 'read', [0, 0x3_0000, 100], () => {
      // The kernel knows how this one ended, and says so later.
      inside(unlucky, 'read', [0, 0x3_0000, 100], () => {});
      unlucky.tracer.exited(9);
      inside(one, 'exit_group', [5], () => {});
    });
  });
  assert.deepEqual(log.take(), [
    'getpid()                                = 7',
    'strace: Process 8 attached',
    '[pid     8] futex(0x30000, FUTEX_WAIT_PRIVATE, 2, NULL <unfinished ...>',
    'strace: Process 9 attached',
    '[pid     9] read(0 <unfinished ...>',
    'strace: Process 10 attached',
    '[pid    10] read(0 <unfinished ...>)    = ?',
    '[pid    10] +++ killed by SIGKILL +++',
    '[pid     7] exit_group(5)               = ?',
    '[pid     7] +++ exited with 5 +++',
    '[pid     9] <... read resumed> <unfinished ...>) = ?',
    '<... futex resumed>)                    = ?',
  ]);
});

test('a waiting program is visible after a quiet moment', async () => {
  const log = new Log({ hasTimes: true });
  const thread = new Thread(7, log.receive);
  // The thread is inside of the call as long as this function is not called.
  const end = thread.tracer.begin(CALLS.read, [0n, 0x3_0000n, 100n]);
  assert.deepEqual(log.take(), [], 'most calls end soon, and then they are one line');
  await until(() => log.lines.length > 0);
  assert.deepEqual(log.take(), ['read(0 <unfinished ...>']);
  end(0n);
  // It took more than 100 ms, so there is a time.
  assert.match(log.take()[0], /^<\.\.\. read resumed>, "", 100\) += 0 <\d+\.\d{3}>$/);
});

test('a call that nobody expected to wait is visible too', async () => {
  const log = new Log({ hasTimes: true });
  const thread = new Thread(7, log.receive);
  thread.call('getpid', [], 7);
  const end = thread.tracer.begin(CALLS.close, [3n]);
  await until(() => log.lines.length > 1);
  assert.deepEqual(log.take(), ['getpid()                                = 7', 'close(3 <unfinished ...>']);
  end(0n);
  // The log did not know everything about it, so the whole call comes again.
  assert.match(log.take()[0], /^close\(3\) += 0 <\d+\.\d{3}>$/);
});

test('flush shows everything that is still running', () => {
  const log = new Log();
  const threads = [7, 8, 9].map((pid) => new Thread(pid, log.receive));
  threads[0].tracer.begin(CALLS.futex, [0x3_0000n, 128n, 2n]);
  threads[1].tracer.begin(CALLS.read, [0n, 0x3_0000n, 100n]);
  threads[2].tracer.begin(CALLS.wait4, [-1n, 0n, 0n, 0n]);
  assert.deepEqual(log.take(), [
    'futex(0x30000, FUTEX_WAIT_PRIVATE, 2, NULL <unfinished ...>',
    'strace: Process 8 attached',
    '[pid     8] read(0 <unfinished ...>',
    'strace: Process 9 attached',
  ]);
  log.log.flush();
  assert.deepEqual(log.take(), [
    '[pid     9] wait4(-1 <unfinished ...>',
    'strace: Process 7 is still in futex(0x30000, FUTEX_WAIT_PRIVATE, 2, NULL <unfinished ...>',
    'strace: Process 8 is still in read(0 <unfinished ...>',
  ]);
  log.log.flush();
  assert.deepEqual(log.take(), [], 'nothing has changed since then');
});

test('times', () => {
  const event = { type: 'call', pid: 7, name: 'getpid', begin: 'getpid(', end: ')', result: '7' } as const;
  const show = (options: ConstructorParameters<typeof TraceLog>[1], ...took: number[]) => {
    const log = new Log({ ...options, hasTimes: true });
    // 2023-11-14 22:13:20 UTC, and a bit.
    const time = 1_700_000_000_123.456;
    for (const duration of took) log.receive({ ...event, time, ended: time + duration });
    return log.take();
  };
  assert.deepEqual(show({}, 99, 101, 2500), [
    'getpid()                                = 7',
    'getpid()                                = 7 <0.101>',
    'getpid()                                = 7 <2.500>',
  ]);
  assert.deepEqual(show({ times: true }, 0.25, 2500), [
    'getpid()                                = 7 <0.000250>',
    'getpid()                                = 7 <2.500000>',
  ]);
  assert.match(show({ clock: true }, 0)[0], /^\d\d:\d\d:20\.12345\d getpid\(\) {32}= 7$/);
});

test('colors', () => {
  const log = new Log({ color: true });
  const thread = new Thread(7, log.receive);
  thread.call('getpid', [], 7);
  thread.call('getpid', [], ENOENT);
  thread.call('getpid', [], ENOSYS);
  thread.tracer.signal(2, 0, 1, 0n);
  assert.deepEqual(log.take(), [
    'getpid()                                = 7',
    '\x1b[33mgetpid()                                = -1 ENOENT (No such file or directory)\x1b[0m',
    '\x1b[1;31mgetpid()                                = -1 ENOSYS (Function not implemented)\x1b[0m',
    '\x1b[36m--- SIGINT {si_signo=SIGINT, si_code=SI_USER, si_pid=1, si_uid=0} ---\x1b[0m',
  ]);
});

test('process numbers of several containers', () => {
  const log = new Log();
  const one = new Thread(1, log.receive, { container: 'web' });
  one.call('getpid', [], 1);
  new Thread(1, log.receive, { container: 'db' }).call('getpid', [], 1);
  one.call('getpid', [], 1);
  assert.deepEqual(log.take(), [
    'getpid()                                = 1',
    'strace: Process db:1 attached',
    '[pid  db:1] getpid()                    = 1',
    '[pid web:1] getpid()                    = 1',
  ]);
});

/** What `exec_info` writes: two counts, then the texts. */
function programInfo(path: string, args: string[], environment: string[]): Uint8Array {
  const texts = new TextEncoder().encode([...args, ...environment, path].map((text) => `${text}\0`).join(''));
  const bytes = new Uint8Array(8 + texts.length);
  new DataView(bytes.buffer).setUint32(0, args.length, true);
  new DataView(bytes.buffer).setUint32(4, environment.length, true);
  bytes.set(texts, 8);
  return bytes;
}

/** A thread that starts a program. */
function startProgram(log: Log, pid: number, ...program: Parameters<typeof programInfo>): Thread {
  const info = programInfo(...program);
  const thread: Thread = new Thread(pid, log.receive, {
    extras: {
      exec_info: (to, length) => {
        if (length >= info.length) new Uint8Array(thread.memory.buffer).set(info, to);
        return info.length;
      },
    },
  });
  // An emulator asks for the size first.
  thread.linux.exec_info!(0x2_0000, 0);
  thread.linux.exec_info!(0x2_0000, info.length);
  return thread;
}

test('programs', () => {
  const log = new Log();
  const thread = startProgram(log, 1, '/bin/busybox', ['ls', '-l', 'x'.repeat(40)], ['PATH=/bin']);
  assert.deepEqual(log.take(), [
    `execve("/bin/busybox", ["ls", "-l", "${'x'.repeat(32)}"...], [/* 1 var */]) = 0`,
  ]);
  const list = thread.put(new BigUint64Array([BigInt(thread.put('ls')), 0n]).buffer);
  thread.call('execve', ['/bin/ls', list, list], ENOENT);
  assert.deepEqual(log.take(), [
    `execve("/bin/ls", ["ls"], ${`0x${list.toString(16)}`} /* 1 var */) = -1 ENOENT (No such file or directory)`,
  ]);

  // It works: the old program never comes back, and the new one may be in another worker.
  assert.throws(() => thread.call('execve', ['/bin/ls', list, 0], trap));
  startProgram(log, 1, '/bin/ls', ['ls'], []).call('getpid', [], 1);
  assert.deepEqual(log.take(), [
    'execve("/bin/ls", ["ls"], NULL)         = 0',
    'getpid()                                = 1',
  ]);
});

test('vfork: the child borrows the thread of its parent', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  const list = thread.put(new BigUint64Array([BigInt(thread.put('true')), 0n]).buffer);
  // From the call on, the kernel sees the child.
  const asChild = (result: number) => (number: number) => (number === CALLS.gettid ? 8n : BigInt(result));
  thread.kernel = asChild(0);
  thread.report('clone', [CLONE_VFORK, 0], 0);
  thread.call('execve', ['/sbin/true', list, 0], asChild(ENOENT));
  thread.call('execve', ['/bin/true', list, 0], asChild(8));
  thread.call('getpid', [], 7);
  assert.deepEqual(log.take(), [
    'clone(child_stack=NULL, flags=CLONE_VM|CLONE_VFORK|SIGCHLD <unfinished ...>',
    'strace: Process 8 attached',
    '[pid     8] execve("/sbin/true", ["true"], NULL) = -1 ENOENT (No such file or directory)',
    '[pid     8] execve("/bin/true", ["true"], NULL) = 0',
    '[pid     7] <... clone resumed>)        = 8',
    '[pid     7] getpid()                    = 7',
  ]);

  // This child finds no program, and ends.
  const other = new Thread(17, log.receive);
  other.kernel = (number) => (number === CALLS.gettid ? 18n : 0n);
  other.report('clone', [CLONE_VFORK, 0], 0);
  other.call('exit_group', [127], 18);
  other.call('getpid', [], 17);
  assert.deepEqual(log.take().slice(1), [
    '[pid    17] clone(child_stack=NULL, flags=CLONE_VM|CLONE_VFORK|SIGCHLD <unfinished ...>',
    'strace: Process 18 attached',
    '[pid    18] exit_group(127)             = ?',
    '[pid    18] +++ exited with 127 +++',
    '[pid    17] <... clone resumed>)        = 18',
    '[pid    17] getpid()                    = 17',
  ]);
});

/** What `take_signal` writes. */
function delivery(values: Record<string, number>, address = 0n): Uint8Array {
  const bytes = new Uint8Array(80);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, values.signal, true);
  view.setInt32(4, values.code ?? 0, true);
  view.setInt32(8, values.pid ?? 0, true);
  view.setInt32(16, values.status ?? 0, true);
  view.setBigUint64(32, address, true);
  return bytes;
}

test('signals', () => {
  const log = new Log();
  const signals = [
    delivery({ signal: SIGCHLD, code: 1, pid: 8, status: 3 }),
    delivery({ signal: -1 }), // Another process reads the memory map, which nobody sees.
    delivery({ signal: 11, code: 1 }, 0xdeadn),
  ];
  const thread: Thread = new Thread(7, log.receive, {
    extras: {
      take_signal: (to) => {
        const next = signals.shift();
        if (next) new Uint8Array(thread.memory.buffer).set(next, to);
        return next ? 1 : 0;
      },
    },
  });
  while (thread.linux.take_signal!(0x2_0000));
  assert.deepEqual(log.take(), [
    '--- SIGCHLD {si_signo=SIGCHLD, si_code=CLD_EXITED, si_pid=8, si_uid=0, si_status=3, si_utime=0, si_stime=0} ---',
    '--- SIGSEGV {si_signo=SIGSEGV, si_code=SEGV_MAPERR, si_addr=0xdead} ---',
  ]);
});

test('a program that crashes', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive, { extras: { fault: () => {}, take_signal: trap } });
  thread.linux.fault!(11, 2, 0x4_0000n);
  assert.throws(() => thread.linux.take_signal!(0x2_0000), WebAssembly.RuntimeError);
  assert.deepEqual(log.take(), [
    '--- SIGSEGV {si_signo=SIGSEGV, si_code=SEGV_ACCERR, si_addr=0x40000} ---',
    '+++ killed by SIGSEGV +++',
  ]);
});

test('a thread that ends on its own', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive, { extras: { exit_thread: trap } });
  assert.throws(() => thread.linux.exit_thread!(4, 0), WebAssembly.RuntimeError);
  assert.deepEqual(log.take(), ['exit(4)                                 = ?', '+++ exited with 4 +++']);
});

test('calls that the emulator passes on are not shown twice', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  thread.call('mmap', [0, 4096, 1, 1, 3, 0], 0x1000_0000);
  thread.report('mmap', [0, 4096, 1, 1, 3, 0], 0x1000_0000);
  assert.equal(log.take().length, 1);
  // But these are two calls.
  thread.report('brk', [0], 0x50_0000);
  thread.report('brk', [0], 0x50_0000);
  assert.deepEqual(log.take(), Array(2).fill('brk(NULL)                               = 0x500000'));
});

test('an end that comes too late is not taken for the end of something else', () => {
  const log = new Log();
  const [old, next] = [new Thread(7, log.receive), new Thread(7, log.receive)];
  const finishOld = old.tracer.begin(CALLS.futex, [0x3_0000n, 128n, 2n]);
  const finishNext = next.tracer.begin(CALLS.read, [0n, 0x3_0000n, 100n]);
  finishOld(0n);
  finishNext(0n);
  assert.deepEqual(log.take(), [
    'futex(0x30000, FUTEX_WAIT_PRIVATE, 2, NULL) = ?',
    'read(0, "", 100)                        = 0',
  ]);
});

test('notes', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  const end = thread.tracer.begin(CALLS.read, [0n, 0x3_0000n, 100n]);
  thread.tracer.note('something to know');
  end(0n);
  assert.deepEqual(log.take(), [
    'read(0 <unfinished ...>',
    'something to know',
    '<... read resumed>, "", 100)            = 0',
  ]);
});

test('a mistake in the kernel is visible, and the emulator still sees it', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  const mistake = new RangeError('offset is out of bounds');
  assert.throws(
    () => thread.call('getpid', [], () => {
      throw mistake;
    }),
    (error) => error === mistake,
  );
  assert.deepEqual(log.take(), ['getpid()                                = ? (offset is out of bounds)']);
});

test('many threads that come and go do not fill the memory', () => {
  const log = new Log();
  const event = { type: 'call', name: 'getpid', begin: 'getpid(', end: ')', result: '7' } as const;
  // All of this has happened a while ago.
  const time = Date.now() - 60_000;
  log.receive({ ...event, pid: 1, time });
  for (let pid = 2; pid < 5000; pid++) {
    log.receive({ ...event, pid, time: time + pid });
    log.receive({ type: 'exit', pid, time: time + pid + 0.5, text: '+++ exited with 0 +++' });
  }
  log.take();
  log.receive({ ...event, pid: 1, time: time + 6000 });
  assert.deepEqual(log.take(), ['getpid()                                = 7'], 'nobody else is there');
});
