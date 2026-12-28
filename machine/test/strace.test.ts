// How --strace shows single calls. strace/calls.jsonl has calls that a real strace 7.2 has
// shown on arm64, with the memory that it read, and what it wrote. How the calls of several
// threads become lines is in strace-log.test.ts.
// To run only this: node --test machine/test/strace.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Tracer, type LinuxCall, type TraceEvent, type Tracee } from '../src/strace.ts';
import { CALLS, Log, Thread, type ThreadOptions } from './strace/program.ts';
import { expected, Replay, withoutText, type Recorded } from './strace/replay.ts';

const file = new URL('strace/calls.jsonl', import.meta.url);
const recorded: (Recorded & { verbose?: true })[] = readFileSync(file, 'utf8')
  .trimEnd()
  .split('\n')
  .map((line) => JSON.parse(line));

test(`${recorded.length} calls look the way strace shows them`, () => {
  assert.ok(recorded.length > 500);
  const [want, got]: string[][] = [[], []];
  for (const call of recorded) {
    const shown = new Replay({ verbose: call.verbose }).run(call);
    want.push(expected(call));
    got.push(withoutText(shown.whole));
    // What is sent before the call has to be what strace writes before the call.
    want.push(call.begin);
    got.push(shown.begin ?? call.begin);
  }
  assert.deepEqual(got, want);
});

/** Makes one call and returns its line, without the spaces before the result. */
function show(options: ThreadOptions, make: (thread: Thread) => void): string {
  const log = new Log();
  make(new Thread(7, log.receive, options));
  return log.take().map((line) => line.replace(/\) += /, ') = ')).join('\n');
}

const fromHex = (text: string) => Uint8Array.fromHex(text.replaceAll(/\s/g, ''));

test('structures that are different on x86-64', () => {
  // From a program on x86-64, which has written 11 bytes to a file and asked for `stat`.
  const stat = fromHex(`
    9200000000000000 6d99340000000000 0100000000000000 a0810000 e8030000 d0070000 00000000
    0000000000000000 0b00000000000000 0010000000000000 0800000000000000 00f1536500000000 15cd5b0700000000
    00105e5f00000000 0500000000000000 bd532c6b00000000 a6c5820f00000000 ${'00'.repeat(24)}
  `);
  const device = fromHex(`
    cd00000000000000 0500000000000000 0100000000000000 b6210000 00000000 00000000 00000000
    0301000000000000 0000000000000000 0010000000000000 0000000000000000 8d532c6b00000000 e618c83500000000
    8d532c6b00000000 e618c83500000000 8d532c6b00000000 e618c83500000000 ${'00'.repeat(24)}
  `);
  const fstat = (bytes: Uint8Array) => (thread: Thread) => {
    thread.call('fstat', [3, 0x3_0000], () => {
      new Uint8Array(thread.memory.buffer).set(bytes, 0x3_0000);
      return 0n;
    });
  };
  const x64 = { architecture: 'x64' } as const;
  assert.equal(show(x64, fstat(stat)), 'fstat(3, {st_mode=S_IFREG|0640, st_size=11, ...}) = 0');
  assert.equal(show(x64, fstat(device)), 'fstat(3, {st_mode=S_IFCHR|0666, st_rdev=makedev(0x1, 0x3), ...}) = 0');
  assert.equal(
    show({ ...x64, verbose: true }, fstat(stat)),
    'fstat(3, {st_dev=makedev(0, 0x92), st_ino=3447149, st_mode=S_IFREG|0640, st_nlink=1, ' +
      'st_uid=1000, st_gid=2000, st_blksize=4096, st_blocks=8, st_size=11, ' +
      'st_atime=1700000000 /* 2023-11-14T22:13:20.123456789+0000 */, st_atime_nsec=123456789, ' +
      'st_mtime=1600000000 /* 2020-09-13T12:26:40.000000005+0000 */, st_mtime_nsec=5, ' +
      'st_ctime=1798067133 /* 2026-12-23T23:05:33.260228518+0000 */, st_ctime_nsec=260228518}) = 0',
  );
  // An `epoll_event` has 12 bytes there, and 16 everywhere else.
  const event = (bytes: string) => (thread: Thread) => {
    thread.call('epoll_ctl', [5, 1, 3, thread.put(fromHex(bytes))]);
  };
  const line = 'epoll_ctl(5, EPOLL_CTL_ADD, 3, {events=EPOLLIN|EPOLLET, data=0x1122334455667788}) = 0';
  assert.equal(show(x64, event('01000080 8877665544332211')), line);
  assert.equal(show({}, event('01000080 00000000 8877665544332211')), line);
  // Some flags of `open` have other numbers.
  const open = (flags: number) => (thread: Thread) => void thread.call('openat', [-100, '/tmp', flags], 3);
  assert.equal(show(x64, open(0o200000)), 'openat(AT_FDCWD, "/tmp", O_RDONLY|O_DIRECTORY) = 3');
  assert.equal(show({}, open(0o40000)), 'openat(AT_FDCWD, "/tmp", O_RDONLY|O_DIRECTORY) = 3');
});

test('how much of a string is shown', () => {
  const write = (thread: Thread) => void thread.call('write', [1, 'x'.repeat(40), 40], 40);
  assert.equal(show({}, write), `write(1, "${'x'.repeat(32)}"..., 40) = 40`);
  assert.equal(show({ strings: 5 }, write), 'write(1, "xxxxx"..., 40) = 40');
  assert.equal(show({ strings: 1000 }, write), `write(1, "${'x'.repeat(40)}", 40) = 40`);
  // Paths are shown in full.
  const open = (thread: Thread) => void thread.call('openat', [-100, `/${'x'.repeat(40)}`, 0], 3);
  assert.equal(show({ strings: 5 }, open), `openat(AT_FDCWD, "/${'x'.repeat(40)}", O_RDONLY) = 3`);
});

test('every number has a line', () => {
  const log = new Log();
  const thread = new Thread(7, log.receive);
  for (let number = 0; number <= 480; number++) thread.linux.call(number, 0n, 0n, 0n, 0n, 0n, 0n);
  const lines = log.take();
  assert.equal(lines.length, 481);
  const nameless = lines.flatMap((line, number) => (line.startsWith('syscall_') ? [number] : []));
  // Linux keeps 244 to 259 for other architectures, and jumps from 294 to 424.
  const between = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  assert.deepEqual(nameless, [...between(244, 259), ...between(295, 423), ...between(472, 480)]);
  assert.equal(lines[250], 'syscall_0xfa(0, 0, 0, 0, 0, 0)          = 0');
});

/** Numbers that are always the same, so that a failure can be repeated. */
function randomNumbers(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

test('nonsense changes nothing for the program', () => {
  const random = randomNumbers(1);
  for (const architecture of ['arm64', 'x64'] as const) {
    const events: TraceEvent[] = [];
    const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
    const words = new Uint32Array(memory.buffer);
    // Small numbers, addresses, flags, and anything.
    const number = () => [random(20), 0x1_0000 + random(0x2_0000), 1 << random(32), random(2 ** 32)][random(4)];
    for (let at = 0; at < words.length; at++) words[at] = random(3) ? number() : 0;
    const argument = () => {
      const value = BigInt(number());
      // Addresses at the very end of the memory, negative numbers, and what is far too big.
      return [value, value, value, 0x3_0000n - BigInt(random(64)), -value, value << 32n][random(6)];
    };
    const tracee = { memory, architecture, pid: () => 7, readShared: () => null };
    for (const verbose of [false, true]) {
      const tracer = new Tracer(tracee, (event) => events.push(event), { verbose });
      let passed: unknown[] = [];
      let answer = 0n;
      const call = tracer.wrap((...args) => {
        passed = args;
        return answer;
      });
      for (let round = 0; round < 10; round++) {
        for (let number = 0; number <= 471; number++) {
          const args = [argument(), argument(), argument(), argument(), argument(), argument()] as const;
          answer = BigInt([0, 1, random(5000), -random(140), -4095, -4096, random(2 ** 32)][random(7)]);
          events.length = 0;
          assert.equal(call(number, ...args), answer);
          assert.deepEqual(passed, [number, ...args], 'the kernel gets the same arguments');
          const calls = events.filter((event) => event.type === 'call');
          const text = calls.map(({ begin = '', end = '', result = '' }) => `${begin}${end} = ${result}`).join('');
          assert.match(text, /^\w+\(.*\) = -?\w/s);
          assert.doesNotMatch(text, /undefined|NaN|\[object|null/, text);
          // This is how the tracer covers up its own mistakes.
          assert.doesNotMatch(text, /, \.\.\.\)/, text);
        }
      }
    }
  }
});

test('the memory of a program can grow during a call', () => {
  const line = show({}, (thread) => {
    const end = thread.memory.buffer.byteLength;
    thread.call('read', [3, end + 100, 10], () => {
      thread.memory.grow(1);
      new Uint8Array(thread.memory.buffer).set([104, 105], end + 100);
      return 2n;
    });
  });
  assert.equal(line, 'read(3, "hi", 10) = 2');
});

test('texts right at the end of the memory', () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const bytes = new Uint8Array(memory.buffer);
  const lines: string[] = [];
  const tracer = new Tracer({ memory, architecture: 'arm64', pid: () => 7 }, (event) => {
    if (event.type === 'call') lines.push(event.begin!);
  });
  const call = tracer.wrap(() => 0n);
  const openAt = (address: number) => call(CALLS.openat, -100n, BigInt(address), 0n, 0n, 0n, 0n);
  bytes.set(new TextEncoder().encode('/end\0'), 0x1_fffb);
  openAt(0x1_fffb);
  // Without the zero, there is no text.
  bytes[0x1_ffff] = 33;
  openAt(0x1_fffb);
  openAt(0x2_0000);
  assert.deepEqual(lines, [
    'openat(AT_FDCWD, "/end", O_RDONLY',
    'openat(AT_FDCWD, 0x1fffb, O_RDONLY',
    'openat(AT_FDCWD, 0x20000, O_RDONLY',
  ]);
});

test('the memory that programs share is somewhere else', () => {
  const shared = new Uint8Array(0x1000);
  shared.set(new TextEncoder().encode('shared\0'), 0xff0);
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const asked: [number, number][] = [];
  const events: TraceEvent[] = [];
  const tracee: Tracee = {
    memory,
    architecture: 'arm64',
    pid: () => 7,
    readShared: (address, length) => {
      asked.push([address, length]);
      const start = address - 0xc000_0000;
      return start + length <= shared.length ? shared.slice(start, start + length) : null;
    },
  };
  const call: LinuxCall = new Tracer(tracee, (event) => events.push(event)).wrap(() => 6n);
  call(CALLS.write, 1n, 0xc000_0ff0n, 6n, 0n, 0n, 0n);
  // A path can end right before memory that is not there.
  call(CALLS.openat, -100n, 0xc000_0ff0n, 0n, 0n, 0n, 0n);
  call(CALLS.write, 1n, 0xc000_1000n, 6n, 0n, 0n, 0n);
  const begins = events.flatMap((event) => (event.type === 'call' && event.begin ? [event.begin] : []));
  assert.deepEqual(begins, [
    'write(1, "shared", 6',
    'openat(AT_FDCWD, "shared", O_RDONLY',
    'write(1, 0xc0001000, 6',
  ]);
  assert.ok(asked.every(([address]) => address >= 0xc000_0000));
});

test('results that are addresses', () => {
  const map = (result: number) => (thread: Thread) => thread.report('mmap', [0, 4096, 3, 0x22, -1, 0], result);
  const start = 'mmap(NULL, 4096, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0) =';
  assert.equal(show({}, map(0x1000_0000)), `${start} 0x10000000`);
  assert.equal(show({}, map(0xc001_0000)), `${start} 0xc0010000`);
  // The same address, if somebody took it for a number with a sign.
  assert.equal(show({}, map(0xc001_0000 | 0)), `${start} 0xc0010000`);
  assert.equal(show({}, map(-12)), `${start} -1 ENOMEM (Cannot allocate memory)`);
});

/** `RTM_GETLINK` for all network interfaces. */
const GET_LINKS = fromHex('20000000 1200 0103 01000000 00000000 00 00 0000 00000000 00000000 00000000');

test('netlink messages', () => {
  const message =
    '[{nlmsg_len=32, nlmsg_type=RTM_GETLINK, nlmsg_flags=NLM_F_REQUEST|NLM_F_DUMP, nlmsg_seq=1, nlmsg_pid=0}, ' +
    '{ifi_family=AF_UNSPEC, ifi_type=ARPHRD_NETROM, ifi_index=0, ifi_flags=0, ifi_change=0}]';
  const bytes = `" ${'\\0'.repeat(3)}\\22\\0\\1\\3\\1${'\\0'.repeat(23)}"`;
  const address = fromHex('1000 0000 00000000 00000000');
  type Step = (thread: Thread) => void;
  const open: Step = (thread) => thread.call('socket', [16, 3, 0], 4);
  const close: Step = (thread) => thread.call('close', [4]);
  const send: Step = (thread) => thread.call('sendto', [4, thread.put(GET_LINKS), 32, 0, 0, 0], 32);
  const sendTo: Step = (thread) =>
    thread.call('sendto', [4, thread.put(GET_LINKS), 32, 0, thread.put(address), 12], 32);
  const last = (...steps: Step[]) => {
    const lines = show({}, (thread) => steps.forEach((step) => step(thread)));
    return lines.split('\n').at(-1);
  };
  assert.equal(last(open, send), `sendto(4, ${message}, 32, 0, NULL, 0) = 32`);
  // Nobody has said that this is a netlink socket.
  assert.equal(last(send), `sendto(4, ${bytes}, 32, 0, NULL, 0) = 32`);
  assert.equal(last(open, close, send), `sendto(4, ${bytes}, 32, 0, NULL, 0) = 32`);
  // Here the address says it, but not which protocol. So only the header is clear.
  const type = 'nlmsg_type=0x12 /* NLMSG_??? */, nlmsg_flags=NLM_F_REQUEST|0x300';
  const header = `{nlmsg_len=32, ${type}, nlmsg_seq=1, nlmsg_pid=0}`;
  const shownAddress = '{sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}';
  assert.equal(
    last(sendTo),
    `sendto(4, [${header}, "${'\\x00'.repeat(16)}"], 32, 0, ${shownAddress}, 12) = 32`,
  );
});
