// What a machine has to do. These tests run in Node (machine.test.ts) and in Chrome
// (chromium/run.ts). Each one gets a machine of its own. It throws if something is
// wrong, and can return a text with what it measured.
import type { DiskOptions } from '../src/disk.ts';
import { liveCases } from './live-cases.ts';
import { exitWith, LOOP_FOREVER, wasmProgram } from './modules.ts';
import { momentCases } from './moment-cases.ts';
import { networkCases } from './network-cases.ts';
import { passedFilesCases } from './passed-files-cases.ts';
import { type Container, encode, expect, expectEqual, type Sandbox, sleep, until } from './sandbox.ts';
import { webServers } from './web-servers.ts';

export interface Case {
  /** Which image it needs. Without one, it runs the kernel's test programs, which are wasm. */
  image?: string;
  /** If the files of containers and volumes have to be on a disk, as in the product. */
  disk?: Omit<DiskOptions, 'folder'>;
  /** What it needs that is not there yet. Until then, nobody runs it. */
  waitsFor?: string;
  seconds?: number;
  run(sandbox: Sandbox): Promise<string | void>;
}

const SIGINT = 2;
const SIGKILL = 9;

/** Numbers that have to be the same again after a lot of work. */
async function settled(sandbox: Sandbox) {
  let last = '';
  return until(async () => {
    const { pool, kernel } = await sandbox.machine.statistics();
    const now = JSON.stringify([pool.spaces, pool.workers, kernel.heap]);
    const isSettled = now === last && pool.idleSpaces === pool.spaces;
    last = now;
    await sleep(50);
    return isSettled && { ...pool, heap: kernel.heap };
  }, 'The machine does not come to rest');
}

const median = (times: number[]) => times.toSorted((a, b) => a - b)[times.length >> 1];
const us = (ms: number) => `${(1000 * ms).toFixed(0)} µs`;

export const cases: Record<string, Case> = {
  'every call of the kernel does what it should': {
    async run(sandbox) {
      const container = await sandbox.container();
      const { code, stdout, stderr } = await container.run(['/bin/calls', 'all', 'with spaces, and ü'], {
        env: ['LANG=C', 'HOME=/home/me'],
        terminal: { width: 80, height: 24 },
      });
      expect(code === 0 && stdout.includes('all checks passed'), `${stdout}${stderr}`);
    },
  },

  'programs can jump out of signal handlers, and run all of them at once': {
    async run(sandbox) {
      const container = await sandbox.container();
      expectEqual(await container.run(['jumps', '20000']), {
        code: 0,
        stdout: 'out of a handler: 20000\nfrom one handler to the other: 40000\nout of two handlers: 40000\n'
          + 'all handlers at once: 1\nstill here: 1\n',
        stderr: '',
      });
    },
  },

  'a program can be stopped in its start function': {
    async run(sandbox) {
      const container = await sandbox.container();
      const files = { endless: { start: LOOP_FOREVER, main: exitWith(1) }, usual: { start: [], main: exitWith(7) } };
      for (const [name, program] of Object.entries(files)) {
        await sandbox.machine.addFiles(container.spec.id, [[`/bin/${name}`, { content: wasmProgram(program), mode: 0o755 }]]);
      }
      expectEqual((await container.run(['usual'])).code, 7, 'The exit code after a start function');
      const endless = await container.start(['endless']);
      await sleep(200);
      await endless.handle.signal(SIGKILL);
      expectEqual((await endless.result()).code, 128 + SIGKILL, 'The exit code');
      await until(async () => (await sandbox.machine.statistics()).pool.idleWorkers > 0, 'Its worker is still busy');
    },
  },

  'input, output and exit codes': {
    async run(sandbox) {
      const container = await sandbox.container();
      expectEqual(await container.run(['echo', 'one', 'two']), { code: 0, stdout: 'one two\n', stderr: '' });
      expectEqual(await container.run(['cat'], { type: 'some input' }), { code: 0, stdout: 'some input', stderr: '' });
      expectEqual((await container.run(['cat'])).code, 0, 'The exit code of `cat` without input');
      const long = 'x'.repeat(1_000_000);
      expectEqual((await container.run(['cat'], { type: long })).stdout === long, true, 'A megabyte through a pipe');
    },
  },

  'programs that do not exist or cannot run': {
    async run(sandbox) {
      const container = await sandbox.container();
      await sandbox.machine.addFiles(container.spec.id, [
        ['/bin/text', { content: encode('hello'), mode: 0o755 }],
        ['/bin/lost', { content: encode('#!/bin/nothing\n'), mode: 0o755 }],
        ['/bin/empty', { content: new Uint8Array(), mode: 0o755 }],
        ['/bin/closed', { content: new Uint8Array(8), mode: 0o644 }],
      ]);
      const kindOf = (...args: string[]) => container.start(args).then(() => 'started', (error) => error.kind);
      const kinds = [kindOf('nothing'), kindOf('/bin/nothing'), kindOf('/bin/closed'), kindOf('closed')];
      // As in Docker, the search in PATH skips files that cannot be run.
      expectEqual(await Promise.all(kinds), ['programNotFound', 'programNotFound', 'cannotRun', 'programNotFound']);

      // If the user may run a file, and it is no program, it starts and says so, as in Docker.
      const failed = (stderr: string) => ({ code: 255, stdout: '', stderr });
      expectEqual(await container.run(['text']), failed('exec /bin/text: exec format error\n'));
      expectEqual(await container.run(['/bin/empty']), failed('exec /bin/empty: exec format error\n'));
      expectEqual(await container.run(['/bin/lost']), failed('exec /bin/lost: no such file or directory\n'));
      const main = await container.start(['cat'], { input: true });
      expectEqual(await (await container.exec(['text'])).result(), failed('exec /bin/text: exec format error\n'));
      const inTerminal = await container.exec(['lost'], { terminal: { width: 80, height: 24 } });
      expectEqual(await inTerminal.result(),
        { code: 255, stdout: 'exec /bin/lost: no such file or directory\r\n', stderr: '' });
      await main.handle.endInput();
      expectEqual((await main.result()).code, 0);
      expectEqual((await container.run(['echo', 'ok'])).stdout, 'ok\n');
    },
  },

  'a program in an endless loop can be killed': {
    async run(sandbox) {
      const container = await sandbox.container();
      const program = await container.start(['spin']);
      await program.shows('counting');
      const start = performance.now();
      await program.handle.signal(SIGKILL);
      expectEqual((await program.result()).code, 128 + SIGKILL);
      const ms = performance.now() - start;
      expectEqual((await container.run(['echo', 'ok'])).stdout, 'ok\n');
      return `${ms.toFixed(0)} ms until it had ended`;
    },
  },

  'other programs end with the main one': {
    async run(sandbox) {
      const container = await sandbox.container();
      const main = await container.start(['cat'], { input: true });
      const other = await container.exec(['spin']);
      await other.shows('counting');
      expect(other.handle.pid !== main.handle.pid, 'Two programs have the same number');
      await main.handle.endInput();
      expectEqual((await main.result()).code, 0);
      expectEqual((await other.result()).code, 128 + SIGKILL);
    },
  },

  'a terminal edits lines and sends signals': {
    async run(sandbox) {
      const container = await sandbox.container();
      const shell = await container.start(['launch'], { terminal: { width: 80, height: 24 }, input: true });
      await shell.shows('$ ');
      await shell.type('echo wrong\x15echo onf\x7fe two\r');
      await shell.shows('\r\n');
      expectEqual(await shell.shows('$ '), 'one two\r\n');
      const times: number[] = [];
      for (let round = 0; round < 30; round++) {
        const start = performance.now();
        await shell.type(`echo ${round}\r`);
        await shell.shows(`${round}\r\n${round}\r\n$ `);
        times.push(performance.now() - start);
      }
      await shell.type('spin\r');
      await shell.shows('counting');
      await shell.type('\x03');
      await shell.shows(`ended by signal ${SIGINT}]`);
      await shell.type('\x04');
      expectEqual((await shell.result()).code, 0);
      return `a line typed, a program run and its output shown: ${median(times).toFixed(1)} ms`;
    },
  },

  'a program writes only as fast as somebody reads': {
    async run(sandbox) {
      const container = await sandbox.container();
      const handle = await sandbox.machine.start({
        ...container.spec,
        program: { args: ['yes'], env: ['PATH=/bin'], workingDir: '/', user: '', terminal: null, input: false },
      });
      await sleep(300);
      const { kernelMemory } = await sandbox.machine.statistics();
      expect(kernelMemory < 64 << 20, `The kernel keeps ${kernelMemory} bytes`);
      let bytes = 0;
      const start = performance.now();
      while (performance.now() - start < 500) bytes += (await handle.output())!.data.length;
      const speed = bytes / 500 / 1000;
      await handle.signal(SIGKILL);
      while (await handle.output());
      return `${speed.toFixed(0)} MB/s`;
    },
  },

  'hundreds of programs leave nothing behind': {
    seconds: 60,
    async run(sandbox) {
      const container = await sandbox.container();
      const churn = async (count: number, together: number) => {
        const { code, stdout, stderr } = await container.run(['churn', `${count}`, `${together}`]);
        expect(code === 0, `${stdout}${stderr}`);
        return Number(stdout.match(/(\d+) us each/)![1]);
      };
      await churn(100, 4);
      const before = await settled(sandbox);
      const one = await churn(500, 1);
      const four = await churn(500, 4);
      const after = await settled(sandbox);
      expectEqual(after.heap, before.heap, 'The size of the kernel heap');
      // On a busy computer, it takes a while until a worker has cleared its memory. Meanwhile, others are needed.
      const created = after.createdWorkers - before.createdWorkers;
      expect(created < 60, `${created} workers were created for 1000 programs`);
      return `${one} µs to start a program and wait for it, ${four} µs with 4 at the same time`;
    },
  },

  'containers come and go': {
    seconds: 60,
    async run(sandbox) {
      const times: number[] = [];
      let first;
      for (let round = 0; round < 100; round++) {
        const container = await sandbox.container();
        const start = performance.now();
        expectEqual((await container.run(['echo', `${round}`])).stdout, `${round}\n`);
        times.push(performance.now() - start);
        await container.remove();
        if (round === 10) first = await settled(sandbox);
      }
      const last = await settled(sandbox);
      // The kernel does not free the files of a container yet. Without that, this has to be 0.
      const left = (last.heap - first!.heap) / 89;
      expect(left < 130_000, `${left} bytes of the kernel heap are left of every container`);
      return `${median(times).toFixed(1)} ms to run a program in a new container`;
    },
  },

  'a program of an image': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      expectEqual(await container.run(['echo', 'hi']), { code: 0, stdout: 'hi\n', stderr: '' });
      expectEqual((await container.run(['false'])).code, 1);
      expectEqual((await container.run(['cat'], { type: 'some input' })).stdout, 'some input');
    },
  },

  'limits, more groups, and files that nobody can change': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', {
        readOnly: true,
        ulimits: [{ name: 'nofile', soft: 100, hard: 200 }, { name: 'core', soft: -1, hard: -1 }],
        mounts: [{ type: 'tmpfs', target: '/cache', readOnly: false, size: null, mode: null, uid: null, gid: null }],
      });
      const script = 'ulimit -n; ulimit -Hn; ulimit -c; id -G; touch /cache/new /dev/shm/new && echo written; touch /new; touch /etc/resolv.conf';
      const { stdout, stderr } = await container.run(['sh', '-c', script], { groups: ['10', 'video'] });
      expectEqual(stdout, '100\n200\nunlimited\n0 1 2 3 4 6 10 10 11 20 26 27 27\nwritten\n');
      expectEqual(stderr, 'touch: /new: Read-only file system\ntouch: /etc/resolv.conf: Read-only file system\n');
      const other = await sandbox.container('alpine');
      expectEqual((await other.run(['sh', '-c', 'ulimit -n; ulimit -Hn; touch /new && echo written'])).stdout,
        '1024\n524288\nwritten\n');
    },
  },

  'settings of the kernel for one container': {
    image: 'alpine',
    async run(sandbox) {
      const sysctls = { 'net.core.somaxconn': '1024', 'net.ipv4.ping_group_range': '0 100', 'kernel.shmmax': '5' };
      const container = await sandbox.container('alpine', { sysctls });
      const read = ['sh', '-c', 'cd /proc/sys; cat net/core/somaxconn net/ipv4/ping_group_range kernel/shmmax; echo 5 > net/core/somaxconn'];
      // The second time, everything is mounted anew.
      for (let time = 0; time < 2; time++) {
        const { stdout, stderr } = await container.run(read);
        expectEqual(stdout, '1024\n0\t100\n5\n');
        expect(stderr.includes('Read-only file system'), stderr);
      }
      const other = await sandbox.container('alpine');
      expectEqual((await other.run(read)).stdout, '4096\n0\t2147483647\n18446744073692774399\n');
      // Each interface has its own.
      const forAll = { 'net.ipv6.conf.all.disable_ipv6': '1', 'net.ipv4.conf.all.src_valid_mark': '1' };
      const marks = ['sh', '-c', 'cd /proc/sys/net; cat ipv6/conf/all/disable_ipv6 ipv6/conf/default/disable_ipv6 ipv4/conf/all/src_valid_mark ipv4/conf/lo/src_valid_mark'];
      expectEqual((await (await sandbox.container('alpine', { sysctls: forAll })).run(marks)).stdout, '1\n0\n1\n0\n');
      for (const [name, value] of [['net.core.nothing', '1'], ['net.core.somaxconn', 'abc']]) {
        const wrong = await sandbox.container('alpine', { sysctls: { [name]: value } });
        const error = await wrong.start(['true']).then(() => 'started', (error) => error.message);
        expect(error.startsWith(`The sysctl ${name}`), error);
      }
    },
  },

  'capabilities, and nobody who gets more of them': {
    image: 'alpine',
    async run(sandbox) {
      const script = 'grep -E "^Cap(Eff|Bnd)|^NoNew" /proc/self/status; touch /x; chown 5 /x';
      const usual = await sandbox.container('alpine');
      expectEqual(await usual.run(['sh', '-c', script]),
        { code: 0, stdout: 'CapEff:\t00000000a80425fb\nCapBnd:\t00000000a80425fb\nNoNewPrivs:\t0\n', stderr: '' });
      // The last one of Linux, and all of Docker's without CHOWN.
      const capabilities = 2 ** 40 + 0xa80425fa;
      const other = await sandbox.container('alpine', { capabilities, noNewPrivileges: true });
      expectEqual(await other.run(['sh', '-c', script]), {
        code: 1,
        stdout: 'CapEff:\t00000100a80425fa\nCapBnd:\t00000100a80425fa\nNoNewPrivs:\t1\n',
        stderr: 'chown: /x: Operation not permitted\n',
      });
      expectEqual((await other.run(['sh', '-c', script], { user: '1000' })).stdout,
        'CapEff:\t0000000000000000\nCapBnd:\t00000100a80425fa\nNoNewPrivs:\t1\n');
    },
  },

  'numbers of processes that begin where the engine says': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', { lastPid: 5000 });
      const main = await container.start(['sh', '-c', 'echo $$; sh -c "echo \\$\\$; exit"; sleep 1000; :']);
      await until(async () => (await sandbox.machine.processes(container.spec.id)).some(({ name }) => name === 'sleep'), 'sleep does not start');
      expectEqual((await sandbox.machine.processes(container.spec.id)).map(({ pid }) => pid), [1, 5002]);
      expectEqual((await (await container.exec(['sh', '-c', 'echo $$'])).result()).stdout, '5003\n');
      await main.handle.signal(SIGKILL);
      expectEqual((await main.result()).stdout, '1\n5001\n');
    },
  },

  'a number of threads, and certain processors': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', { limits: { threads: 4, processors: [1, 2] } });
      const main = await container.start(['sleep', '1000']);
      const read = async (script: string) => (await container.exec(['sh', '-c', script])).result();
      const look = 'nproc; cat /sys/fs/cgroup/cpuset.cpus /sys/fs/cgroup/pids.max';
      expectEqual((await read(look)).stdout, '2\n1-2\n4\n');
      // There is room for two more.
      const threeMore = 'sleep 0.01 & sleep 0.01 & sleep 0.01 & wait';
      expect((await read(threeMore)).stderr.includes("can't fork: Resource temporarily unavailable"), 'Too many threads');
      await sandbox.machine.update(container.spec.id, { processors: [3] });
      expectEqual((await read(look)).stdout, '1\n3\nmax\n');
      expectEqual((await read(threeMore)).stderr, '');
      await main.handle.signal(SIGKILL);
      await main.result();
    },
  },

  'signals and orphans, with and without init': {
    image: 'alpine',
    async run(sandbox) {
      const SIGTERM = 15;
      for (const init of [false, true]) {
        const container = await sandbox.container('alpine', { init });
        // An orphan that ends while process 1 never looks at its children.
        const main = await container.start(['sh', '-c', '(sleep 0.1 &); exec sleep 1000']);
        const list = async () => (await (await container.exec(['ps', '-o', 'pid,stat,args'])).result()).stdout;
        const states = await until(async () => {
          const text = await list();
          // While it ends, it has no arguments any more, but still runs.
          return !text.includes('sleep 0.1') && !/ R[A-Z]* +\[sleep\]/.test(text) && text;
        }, 'The orphan does not end');
        expectEqual(/ Z /.test(states), !init, states);
        await main.handle.signal(SIGTERM);
        if (!init) {
          expect((await list()).includes('sleep 1000'), 'Process 1 got a signal that it has no handler for');
          await main.handle.signal(SIGKILL);
        }
        expectEqual((await main.result()).code, 128 + (init ? SIGTERM : SIGKILL));
      }
    },
  },

  'a shell with pipes': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      expectEqual(await container.run(['sh', '-c', 'ls | wc -l; echo done']), { code: 0, stdout: '17\ndone\n', stderr: '' });
      expectEqual(await container.run(['sh', '-c', 'echo a >&2; exit 3']), { code: 3, stdout: '', stderr: 'a\n' });
    },
  },

  'an interactive shell': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const shell = await container.start(['sh'], { terminal: { width: 100, height: 30 }, input: true });
      await shell.shows('# ');
      await shell.type('stty size\r');
      await shell.shows('30 100');
      await shell.handle.resize({ width: 120, height: 40 });
      await shell.type('stty size\r');
      await shell.shows('40 120');
      await shell.type('sleep 100\r');
      await shell.shows('sleep 100\r\n');
      await sleep(100);
      await shell.type('\x03');
      await shell.shows('^C');
      await shell.type('echo $?\r');
      await shell.shows('130');
      await shell.type('exit 7\r');
      expectEqual((await shell.result()).code, 7);
    },
  },

  'a program in wasm takes the place of an emulated one': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      await sandbox.machine.addFiles(container.spec.id, [
        ['/bin/seven', { content: wasmProgram({ main: exitWith(7) }), mode: 0o755 }],
      ]);
      const run = (script: string) => container.run(['sh', '-c', script]);
      expectEqual(await run('exec seven'), { code: 7, stdout: '', stderr: '' });
      // The child of a `fork` does it here, as in bash with every command. The last one is the child of a `vfork`.
      expectEqual(await run('(exec seven); echo $?; (exec seven); echo $?; seven; echo $?'),
        { code: 0, stdout: '7\n7\n7\n', stderr: '' });
      expectEqual(sandbox.log, []);
    },
  },

  'a script that starts hundreds of processes': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const script = 'i=0; while [ $i -lt COUNT ]; do /bin/true; i=$((i+1)); done; echo $i';
      const run = async (count: number) => {
        const start = performance.now();
        expectEqual((await container.run(['sh', '-c', script.replace('COUNT', `${count}`)])).stdout, `${count}\n`);
        return performance.now() - start;
      };
      await run(50);
      const before = await settled(sandbox);
      const time = await run(300);
      const after = await settled(sandbox);
      expectEqual(after.heap, before.heap, 'The size of the kernel heap');
      return `fork, exec and wait: ${us(time / 300)}`;
    },
  },

  'containers at the same time do not disturb each other': {
    image: 'go-programs',
    seconds: 120,
    async run(sandbox) {
      // The numbers of its own processes only, from 1 on. `kill -9 -1` is for all processes.
      const script = `
        sleep 1000 & sleep 1000 &
        i=0; while [ $i -lt 30 ]; do [ "$(echo $i | cat)" = $i ] || echo wrong; i=$((i+1)); done
        echo /proc/[1-9]*; kill -9 -1; wait; echo /proc/[1-9]*`;
      const jobs: [image: string, ...args: string[]][] = [
        ['alpine', 'sh', '-c', script],
        ['go-programs', 'goroutines'], // Many threads.
        ['go-programs', 'processes'], // Threads that start processes, and signals.
      ];
      const run = async ([image, ...args]: typeof jobs[0]) => (await sandbox.container(image)).run(args);
      const alone = [];
      for (const job of jobs) alone.push(await run(job));
      expectEqual(alone[0], { code: 0, stdout: '/proc/1 /proc/2 /proc/3\n/proc/1\n', stderr: '' });
      expectEqual(alone.map(({ code }) => code), [0, 0, 0]);
      // Next to them, a container that does nothing but start processes ends by force.
      const other = await sandbox.container('alpine');
      const busy = await other.start(['sh', '-c', 'f() { while :; do (/bin/true) & /bin/true; done; }; f & f & f']);
      const start = performance.now();
      const together = Promise.all([...jobs, ...jobs].map(run));
      await sleep(300);
      await busy.handle.signal(SIGKILL);
      expectEqual((await busy.result()).code, 128 + SIGKILL);
      expectEqual(await together, [...alone, ...alone]);
      return `6 containers at the same time: ${(performance.now() - start).toFixed(0)} ms`;
    },
  },

  'programs in Go get the memory of those before them': {
    image: 'go-programs',
    seconds: 60,
    async run(sandbox) {
      // Go reserves more than 1 GB of addresses, and uses very little of that.
      const container = await sandbox.container('go-programs');
      const script = 'i=0; while [ $i -lt 20 ]; do hello >/dev/null || exit 1; i=$((i+1)); done; echo $i';
      const start = performance.now();
      expectEqual(await container.run(['sh', '-c', script]), { code: 0, stdout: '20\n', stderr: '' });
      const time = performance.now() - start;
      const { pool: { createdWorkers, startedThreads } } = await sandbox.machine.statistics();
      expect(createdWorkers < 40, `${createdWorkers} workers were created for ${startedThreads} threads`);
      return `${(time / 20).toFixed(0)} ms for each program, ${createdWorkers} workers for ${startedThreads} threads`;
    },
  },

  'a paused container does nothing': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const { id } = container.spec;
      const program = await container.start(['sh', '-c', 'i=0; while :; do i=$((i+1)); echo $i; done']);
      await program.shows('\n1000\n');
      const start = performance.now();
      await sandbox.machine.pause(id);
      const time = performance.now() - start;
      const kernel = async () => (await sandbox.machine.statistics()).kernel;
      const before = await kernel();
      await sleep(200);
      expectEqual(await kernel(), before, 'What the kernel counts during a pause');
      await sandbox.machine.unpause(id);
      await program.shows('\n9000\n');
      await program.handle.signal(SIGKILL);
      return `at rest after ${time.toFixed(1)} ms`;
    },
  },

  'time goes on during a pause': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const start = performance.now();
      const program = await container.start(['sh', '-c', 'sleep 1; echo first']);
      await sleep(300);
      for (let i = 0; i < 5; i++) {
        await sandbox.machine.pause(container.spec.id);
        await sleep(20);
        await sandbox.machine.unpause(container.spec.id);
        await sleep(20);
      }
      await program.shows('first');
      // If each pause began the sleep again, this would be 1500 ms.
      const time = performance.now() - start;
      expect(time > 990, `It only slept ${time} ms`);
      return `\`sleep 1\` with five pauses: ${time.toFixed(0)} ms`;
    },
  },

  'a pause at any moment changes nothing': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const script = 'i=0; while [ $i -lt 200 ]; do x=$(echo $i | cat); [ "$x" = $i ] || echo wrong; /bin/true || echo wrong; i=$((i+1)); done; echo $i';
      const program = await container.start(['sh', '-c', script]);
      const times: number[] = [];
      let isDone = false;
      const result = program.result().finally(() => (isDone = true));
      while (!isDone) {
        await sleep(20 * Math.random());
        const start = performance.now();
        await sandbox.machine.pause(container.spec.id);
        times.push(performance.now() - start);
        if (Math.random() < 0.3) await sleep(10 * Math.random());
        await sandbox.machine.unpause(container.spec.id);
      }
      expectEqual(await result, { code: 0, stdout: '200\n', stderr: '' });
      return `${times.length} pauses of ${median(times).toFixed(1)} ms`;
    },
  },

  'large programs give their memory back': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const script = 'i=0; while [ $i -lt 20 ]; do dd if=/dev/zero of=/dev/null bs=100M count=1 || exit 1; i=$((i+1)); done 2>&-; echo $i';
      const start = performance.now();
      expectEqual(await container.run(['sh', '-c', script]), { code: 0, stdout: '20\n', stderr: '' });
      const time = performance.now() - start;
      await until(async () => {
        const { pool: { memories, spaces } } = await sandbox.machine.statistics();
        return memories <= spaces + 3;
      }, 'The memories of programs that have ended still exist');
      return `${(time / 20).toFixed(0)} ms for a program that uses 100 MB`;
    },
  },

  ...momentCases,
  ...networkCases,
  ...passedFilesCases,
  ...webServers,
  ...liveCases,
};

/** What a container shows, for the tests above. */
export type { Container };
