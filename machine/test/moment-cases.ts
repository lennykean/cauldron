// What a machine has to do when it is saved and goes back. These cases run in Node and in Chrome,
// like the others in cases.ts. The suites in tests/ do more of this with every program that they
// have: see `--rewind` in tests/README.md.
import type { Case } from './cases.ts';
import type { MomentInfo, Output, ProcessHandle } from '../src/machine.ts';
import { type Container, encode, expect, expectEqual, programOf, Running, type RunOptions, type Sandbox, sleep, until, volume } from './sandbox.ts';

const SIGKILL = 9;

/** A program, and what it has written. When the machine goes back, both do. */
class Program {
  readonly handle: ProcessHandle;
  #parts: Output[] = [];
  /** How often the machine has gone back. */
  #life = 0;
  #end: Promise<void>;

  constructor(handle: ProcessHandle) {
    this.handle = handle;
    this.#end = this.#read();
    this.#end.catch(() => {}); // If the test is over before the program.
  }

  async #read(): Promise<void> {
    for (let output; (output = await this.handle.output()); ) {
      // Some of it may be there already, because this is only told after the machine went back.
      while (this.#parts.length && this.#parts.at(-1)!.at >= output.at) this.#parts.pop();
      this.#parts.push({ ...output, data: output.data.slice() });
    }
  }

  get text(): string {
    const decoder = new TextDecoder();
    return this.#parts.map(({ data }) => decoder.decode(data, { stream: true })).join('') + decoder.decode();
  }

  /** The numbers that it has written, one in each line. */
  get numbers(): number[] {
    return this.text.split('\n').slice(0, -1).map(Number);
  }

  save(): () => void {
    const parts = [...this.#parts];
    return () => {
      this.#parts = [...parts];
      this.#life++;
      // It may have ended in the meantime, and now it runs again.
      this.#end = this.#end.then(() => this.#read());
      this.#end.catch(() => {});
    };
  }

  /** Waits for the end, also if the machine goes back once more until then. */
  async result(): Promise<{ code: number; text: string }> {
    for (;;) {
      const life = this.#life;
      await this.#end;
      const { code } = await this.handle.exit();
      if (life === this.#life) return { code, text: this.text };
    }
  }

  type(text: string): Promise<void> {
    return this.handle.input(encode(text));
  }

  /** Nobody types anything any more. */
  end(): Promise<void> {
    return this.handle.endInput();
  }

  kill(): Promise<void> {
    return this.handle.signal(SIGKILL);
  }
}

interface Saved extends MomentInfo {
  restoreAll(): void;
}

/** A machine together with what its programs have written. */
class World {
  readonly #sandbox: Sandbox;
  readonly #programs: Program[] = [];

  constructor(sandbox: Sandbox) {
    this.#sandbox = sandbox;
  }

  async start(container: Container, args: string[], options?: RunOptions): Promise<Program> {
    return this.#follow(await this.#sandbox.machine.start({ ...container.spec, program: programOf(args, options) }));
  }

  async exec(container: Container, args: string[], options?: RunOptions): Promise<Program> {
    return this.#follow(await this.#sandbox.machine.exec(container.spec.id, programOf(args, options)));
  }

  /** Runs a script in a container of its own. */
  async script(text: string, options?: RunOptions): Promise<Program> {
    return this.start(await this.#sandbox.container('alpine'), ['sh', '-c', text], options);
  }

  /** Runs a script next to the main program of a container, and returns what it writes. */
  async run(container: Container, script: string): Promise<string> {
    const { code, text } = await (await this.exec(container, ['sh', '-ec', script])).result();
    expectEqual(code, 0, `The exit code of ${script}`);
    return text;
  }

  #follow(handle: ProcessHandle): Program {
    const program = new Program(handle);
    this.#programs.push(program);
    return program;
  }

  async save(): Promise<Saved> {
    const moment = await this.#sandbox.machine.save();
    const all = this.#programs.map((program) => program.save());
    return { ...moment, restoreAll: () => all.forEach((restore) => restore()) };
  }

  async restore(moment: Saved): Promise<number> {
    const { pause } = await this.#sandbox.machine.restore(moment.id);
    moment.restoreAll();
    return pause;
  }
}

/** Random numbers that are the same again for the same seed. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) / 2 ** 24;
  };
}

const ms = (time: number) => `${time.toFixed(0)} ms`;
const COUNT = 'i=0; while :; do i=$((i+1)); echo $i; sleep 0.02; done';

/** A script that goes back at random moments, and has to end like one that does not. */
async function goBackAtRandom(sandbox: Sandbox): Promise<string> {
  const world = new World(sandbox);
  // Processes, pipes, files, and a shell that keeps a lot in its memory.
  const script = `
    mkdir -p /work && cd /work
    i=0
    while [ $i -lt 25 ]; do
      i=$((i+1))
      seq $i 40 | sed 's/7/seven/' | tee part.$i | md5sum | cut -c1-8 >> sums
      (sleep 0.0$((i % 10)); echo $i >> late) &
      text="$text$(tail -n 1 part.$i)"
      [ $((i % 5)) = 0 ] && rm part.$((i-2)) && wait
      echo "$i $(cat sums | md5sum | cut -c1-8)"
    done
    wait
    sort -n late | md5sum
    ls | md5sum
    echo $text | md5sum`;
  const expected = await (await world.script(script)).result();
  // Only Node has variables.
  const seed = Number(globalThis.process?.env.SEED ?? Math.floor(Math.random() * 1e6));
  const random = randomFrom(seed);
  const program = await world.script(script);
  const moments: Saved[] = [];
  let backs = 0;
  let longest = 0;
  let isOver = false;
  program.result().then(() => (isOver = true), () => {});
  for (let move = 0; move < 40 && !isOver; move++) {
    await sleep(100 * random());
    if (moments.length && random() < 0.5) {
      await world.restore(moments[Math.floor(random() * moments.length)]);
      backs++;
    } else {
      const moment = await world.save();
      longest = Math.max(longest, moment.pause);
      moments.push(moment);
      if (moments.length > 3) await sandbox.machine.forget(moments.shift()!.id);
    }
  }
  const result = await program.result();
  expectEqual(result, expected, `With seed ${seed}, the result`);
  return `seed ${seed}: went back ${backs} times, and stopped for at most ${ms(longest)} to save`;
}

export const momentCases: Record<string, Case> = {
  'an exec whose child keeps the pipes open leaves the checkpoint on release': {
    image: 'alpine',
    disk: {},
    async run(sandbox) {
      const { machine } = sandbox;
      const container = await sandbox.container('alpine');
      const main = await container.start(['sleep', '100']);
      const exec = await container.exec(['sh', '-c', 'echo ready; (sleep 100; echo late) & exit 7']);
      await exec.shows('ready\n');
      expectEqual((await exec.handle.exit()).code, 7);
      const runs = async () => {
        const saved = await machine.beginCheckpoint();
        expect(saved, 'No checkpoint');
        await machine.abortCheckpoint(saved.id);
        return saved.runs.map(({ run }) => run);
      };
      expectEqual(await runs(), [main.handle.run, exec.handle.run], 'Runs while the reader still waits');
      exec.handle.release?.();
      expectEqual(await runs(), [main.handle.run], 'Runs after release');
      expectEqual(await exec.result(), { code: 7, stdout: 'ready\n', stderr: '' });
    },
  },

  'a periodic checkpoint keeps input and EOF queued for a paused container': {
    image: 'alpine',
    disk: {},
    async run(sandbox) {
      const { machine } = sandbox;
      const container = await sandbox.container('alpine');
      const cat = await container.start(['cat'], { input: true });
      await cat.type('ready');
      await cat.shows('ready');
      await machine.pause(container.spec.id);

      const first = await machine.saveCheckpoint();
      expect(first, 'No initial checkpoint');
      const options = { unlessStill: first.cpuTime };
      expectEqual(await machine.saveCheckpoint(options), null, 'A checkpoint without changes');

      await cat.type('one');
      const attempt = await machine.beginCheckpoint(options);
      expect(attempt, 'The checkpoint skipped queued input');
      await machine.abortCheckpoint(attempt.id);
      const retry = await machine.beginCheckpoint(options);
      expect(retry, 'Aborting forgot the queued input');
      await cat.type('two');
      await machine.commitCheckpoint(retry.id);
      expect(await machine.saveCheckpoint(options), 'Committing forgot input received after capture');
      await cat.handle.endInput();
      expect(await machine.saveCheckpoint(options), 'The checkpoint skipped EOF');
      expectEqual(await machine.saveCheckpoint(options), null, 'All input was saved');

      const fresh = await sandbox.restart();
      await fresh.restoreCheckpoint();
      const again = new Running(await fresh.program(cat.handle.run!, cat.handle.pid));
      await fresh.finishRestore();
      await fresh.unpause(container.spec.id);
      expectEqual(await again.result(), { code: 0, stdout: 'readyonetwo', stderr: '' });
    },
  },

  'disk reads during a prepared checkpoint wait for commit or abort': {
    image: 'alpine',
    disk: {},
    async run(sandbox) {
      const { machine } = sandbox;
      const container = await sandbox.container('alpine');
      const { id } = container.spec;
      await container.start(['sleep', '100']);
      const path = '/etc/passwd';
      const before = await machine.readFile(id, path);
      expect(before, 'Missing password file');

      for (const action of ['abort', 'commit', 'suspend']) {
        const prepared = await machine.beginCheckpoint({ freeze: action === 'suspend' });
        expect(prepared, 'No checkpoint');
        const reading = machine.readFile(id, path);
        const picture = machine.live();
        // Both calls reached the kernel thread. It must still be able to take the commit.
        await machine.list();
        if (action === 'abort') await machine.abortCheckpoint(prepared.id);
        else await machine.commitCheckpoint(prepared.id);
        expectEqual(await reading, before);
        expect((await picture).containers.some((entry) => entry.id === id), 'Container missing from live view');
      }
    },
  },

  'a program counts, and goes back to an earlier number': {
    image: 'alpine',
    async run(sandbox) {
      const world = new World(sandbox);
      const program = await world.script(COUNT);
      await until(() => program.numbers.length >= 10, 'It does not count');
      const moment = await world.save();
      const saved = program.numbers.at(-1)!;
      await until(() => program.numbers.at(-1)! >= saved + 20, 'It does not count on');
      const pause = await world.restore(moment);
      expect(program.numbers.at(-1)! < saved + 10, 'It did not go back');
      await until(() => program.numbers.at(-1)! >= saved + 20, 'It does not count on after going back');
      expect(program.numbers.every((number, index) => number === index + 1), `A number is wrong: ${program.numbers.join(' ')}`);
      await program.kill();
      expectEqual((await program.result()).code, 137);
      return `saved ${(moment.size / 1e6).toFixed(1)} MB in ${ms(moment.pause)}, went back in ${ms(pause)}`;
    },
  },

  'a sleep that was halfway takes the rest of its time': {
    image: 'alpine',
    async run(sandbox) {
      const world = new World(sandbox);
      const program = await world.script('echo begin; sleep 2; echo end');
      await until(() => program.text === 'begin\n', 'It does not begin');
      await sleep(500);
      const moment = await world.save();
      await until(() => program.text.includes('end'), 'It does not wake up');
      await world.restore(moment);
      const since = performance.now();
      expectEqual(program.text, 'begin\n', 'What it has written until then');
      const { code, text } = await program.result();
      const time = performance.now() - since;
      expectEqual([code, text], [0, 'begin\nend\n']);
      // It began some time before the first line arrived here.
      expect(time > 1000 && time < 1500 + 1000, `The rest took ${ms(time)} instead of 1500 ms`);
    },
  },

  'programs that have ended run again, and later ones are gone': {
    image: 'alpine',
    async run(sandbox) {
      const world = new World(sandbox);
      const container = await sandbox.container('alpine');
      const main = await world.start(container, ['sh', '-c', 'read line; echo "got $line"; exit 3'], { input: true });
      const before = await world.exec(container, ['sh', '-c', 'echo first; exit 4']);
      expectEqual(await before.result(), { code: 4, text: 'first\n' });
      const moment = await world.save();
      const later = await world.exec(container, ['sh', '-c', 'echo later; exec sleep 100']);
      await until(() => later.text === 'later\n', 'The later one does not start');
      await main.type('one\n');
      expectEqual(await main.result(), { code: 3, text: 'got one\n' });

      await world.restore(moment);
      expectEqual(await before.result(), { code: 4, text: 'first\n' }, 'The result from before the moment');
      expect(await later.handle.exit().then(() => false, () => true), 'The later program is still there');
      const { processes } = await sandbox.machine.list();
      expectEqual(processes.length, 1, 'The number of processes');
      await main.type('two\n');
      expectEqual(await main.result(), { code: 3, text: 'got two\n' });
    },
  },

  'removed containers come back, and new ones go': {
    image: 'alpine',
    async run(sandbox) {
      const world = new World(sandbox);
      const { machine } = sandbox;
      const old = await sandbox.container('alpine');
      const read = async ({ spec }: Container, path: string) => {
        const content = await machine.readFile(spec.id, path);
        return content && new TextDecoder().decode(content);
      };
      const program = await world.start(old, ['sh', '-c', 'echo one > /note; echo ready; read line; cat /note'], { input: true });
      await until(() => program.text === 'ready\n', 'It does not start');
      const { next } = await machine.live();
      const moment = await world.save();
      await (await world.exec(old, ['sh', '-c', 'echo two > /note; rm /etc/alpine-release'])).result();
      expectEqual([await read(old, '/note'), await read(old, '/etc/alpine-release')], ['two\n', null]);
      await program.kill();
      await program.result();
      await old.remove();
      const fresh = await sandbox.container('alpine');
      await world.start(fresh, ['sleep', '100']);

      await world.restore(moment);
      expectEqual([await read(old, '/note'), (await read(old, '/etc/alpine-release')) !== null], ['one\n', true]);
      expect(await machine.readFile(fresh.spec.id, '/note').then(() => false, () => true), 'The new container is still there');
      expectEqual((await machine.processes(old.spec.id)).map(({ name }) => name), ['sh'], 'What runs in it');
      const picture = await machine.live(next);
      expectEqual(picture.containers.map(({ id }) => id), [old.spec.id], 'The containers in the live view');
      expect(picture.missed > 0, 'The live view does not say that something is missing');
      await program.type('go on\n');
      expectEqual(await program.result(), { code: 0, text: 'ready\none\n' });
      // Its number is free again, and so is everything that belonged to it.
      const another = await sandbox.container('alpine');
      expectEqual((await another.run(['hostname'])).stdout, 'test\n');
    },
  },

  'going back does not harm programs in wasm that start later': {
    async run(sandbox) {
      const world = new World(sandbox);
      const container = await sandbox.container();
      const cat = await world.start(container, ['cat'], { input: true });
      await cat.type('one ');
      await until(() => cat.text === 'one ', 'It does not answer');
      const moment = await world.save();
      await cat.type('two ');
      await until(() => cat.text === 'one two ', 'It does not go on after it was saved');
      // Its stack is not in any memory that the machine can copy.
      await world.restore(moment);
      expectEqual(await cat.result(), { code: 137, text: 'one ' });
      expectEqual((await container.run(['echo', 'again'])).stdout, 'again\n');
    },
  },

  'going back often leaves nothing behind': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const world = new World(sandbox);
      const { machine } = sandbox;
      const program = await world.script('i=0; while :; do i=$((i+1)); echo $i | cat; done');
      await until(() => program.numbers.length >= 20, 'It does not count');
      const moment = await world.save();
      const measure = async () => {
        const { kernel, pool, containers } = await machine.statistics();
        return { heap: kernel.heap, spaces: pool.spaces, workers: pool.workers, containers };
      };
      const all: Awaited<ReturnType<typeof measure>>[] = [];
      const pauses: number[] = [];
      for (let round = 0; round < 30; round++) {
        const count = program.numbers.length;
        await until(() => program.numbers.length > count + 3, 'It does not go on');
        pauses.push(await world.restore(moment));
        all.push(await measure());
      }
      const most = (key: 'heap' | 'spaces' | 'workers', from: number, to: number) => Math.max(...all.slice(from, to).map((one) => one[key]));
      for (const key of ['heap', 'spaces', 'workers'] as const) {
        const [early, late] = [most(key, 0, 15), most(key, 15, 30)];
        expect(late <= early * 1.1 + 3, `There are more and more ${key}: ${all.map((one) => one[key]).join(' ')}`);
      }
      expect(program.numbers.every((number, index) => number === index + 1), 'A number is wrong');
      await program.kill();
      expectEqual((await program.result()).code, 137);
      return `went back in ${ms(pauses.toSorted((a, b) => a - b)[pauses.length >> 1])}`;
    },
  },

  'a script has the same result, however often it goes back': { image: 'alpine', seconds: 90, run: goBackAtRandom },

  'a script with its files on a disk has the same result, however often it goes back': {
    image: 'alpine',
    // So small that some files are only in memory, some only on the disk, and most in both.
    disk: { cacheSize: 2 << 20, unwritten: 1 << 20 },
    seconds: 90,
    run: goBackAtRandom,
  },

  'files on a disk are as they were': {
    image: 'alpine',
    disk: { cacheSize: 4 << 20, unwritten: 1 << 20 },
    seconds: 60,
    async run(sandbox) {
      const world = new World(sandbox);
      const settings = { mounts: [volume('data', '/data')] };
      const container = await sandbox.container('alpine', settings);
      // It has a file open all the time, and one that is already deleted.
      const keeper = await world.start(container, ['sh', '-c', `
        echo secret > /data/deleted; exec 3< /data/deleted 4> /work.log; rm /data/deleted
        echo ready; while read line; do echo "$line" >&4; done; cat /work.log <&3 -`], { input: true });
      await until(() => keeper.text === 'ready\n', 'It does not start');
      const shell = async (script: string) => {
        const { code, text } = await (await world.exec(container, ['sh', '-ec', script])).result();
        expectEqual(code, 0, `The exit code of ${script}`);
        return text;
      };
      const look = () => shell(`
        find /work /data /etc /home /work.log | sort | while read name; do stat -c '%n %f %s %u %h %Y' "$name"; done
        find /work /data /etc /work.log -type f | sort | xargs md5sum; ls /bin | md5sum`);
      await shell(`
        mkdir -p /work/deep/er; seq 1 200000 > /work/numbers; cp -r /etc /work/etc; echo small > /work/small
        head -c 5000000 /dev/urandom > /data/noise; ln /data/noise /data/other; ln -s noise /data/link`);
      await keeper.type('one\n');
      await until(async () => (await shell('cat /work.log')) === 'one\n', 'The line does not arrive');
      const before = await look();
      const moment = await world.save();
      // Everything at once, so that some of it is still only in memory.
      await keeper.type('two\n');
      await shell(`
        echo more >> /work/small; rm -r /work/etc /data/other; mv /work/deep /data/deep; chmod 600 /work/numbers
        dd if=/dev/zero of=/data/noise bs=4096 seek=300 count=200 conv=notrunc 2> /dev/null; rm /bin/tar /etc/motd
        head -c 6000000 /dev/urandom > /work/new; sync; : > /work/numbers; echo last > /home/last; echo x >> /etc/hosts.allow`);
      const later = await look();
      expect(later !== before, 'Nothing has changed');
      const second = await world.save();
      await shell('rm -r /work /data/*; seq 1 100000 > /data/link');

      const pause = await world.restore(moment);
      expectEqual(await look(), before, 'What is there after going back');
      await keeper.type('three\n');
      await shell('echo something else > /work/small; head -c 3000000 /dev/urandom > /data/noise');
      await world.restore(second);
      expectEqual(await look(), later, 'What is there after going to a later moment');
      await world.restore(moment);
      expectEqual(await look(), before, 'What is there after going back again');

      // Also if the container and its volume are gone.
      await keeper.kill();
      await keeper.result();
      await container.remove();
      await sandbox.machine.removeVolume('data');
      const fresh = await sandbox.container('alpine', settings);
      expectEqual((await fresh.run(['ls', '/data', '/work'])).stdout, '/data:\n', 'What a new container finds');
      await world.restore(moment);
      expectEqual(await look(), before, 'What is there after everything was deleted');
      await keeper.type('four\n');
      await keeper.end();
      expectEqual(await keeper.result(), { code: 0, text: 'ready\none\nfour\nsecret\n' });
      return `went back in ${ms(pause)}`;
    },
  },

  'files of Cauldron itself stay as they are': {
    image: 'alpine',
    disk: {},
    async run(sandbox) {
      const world = new World(sandbox);
      const container = await sandbox.container('alpine', { mounts: [volume('data', '/data'), volume('.host', '/host')] });
      // It has them open all the time. Somebody replaces the token.
      const keeper = await world.start(container, ['sh', '-c', `
        echo old > /host/token; exec 3>> /data/log 4>> /host/log 5< /host/token; echo ready
        while read line; do echo "$line" >&3; echo "$line" >&4; done; cat <&5`], { input: true });
      await until(() => keeper.text === 'ready\n', 'It does not start');
      const watcher = await world.exec(container, ['inotifyd', '-', '/host:n']);
      // On a busy PC, it can take longer to start than everything below. Then the moment would have no watch.
      await until(async () => {
        await world.run(container, 'rm -f /host/first; touch /host/first');
        return watcher.text.includes('first');
      }, 'The watcher does not watch');
      const type = async (line: string) => {
        await keeper.type(`${line}\n`);
        await until(async () => (await world.run(container, 'tail -n 1 /host/log')) === `${line}\n`, `"${line}" does not arrive`);
      };
      await type('one');
      const moment = await world.save();
      await type('two');
      await world.run(container, 'echo new > /host/new; mv /host/new /host/token');

      for (const line of ['three', 'four']) {
        await world.restore(moment);
        expectEqual(await world.run(container, 'cat /data/log /host/token'), 'one\nnew\n', 'What is there after going back');
        await until(() => /^o\t/m.test(watcher.text), 'Nobody tells the watcher that it has missed something');
        await type(line);
      }
      expectEqual(await world.run(container, 'cat /data/log'), 'one\nfour\n', 'The file that goes back');
      expectEqual(await world.run(container, 'cat /host/log'), 'one\ntwo\nthree\nfour\n', 'The file that does not');
      await keeper.end();
      expectEqual(await keeper.result(), { code: 1, text: 'ready\ncat: read error: Stale file handle\n' });
      await watcher.kill();
    },
  },

  'a server is still there after going back, and connections from outside break': {
    image: 'alpine',
    async run(sandbox) {
      const world = new World(sandbox);
      const { machine } = sandbox;
      const container = await sandbox.container('alpine');
      const { id } = container.spec;
      const server = await world.start(container, ['nc', '-lk', '-p', '80', '-e', 'cat']);
      const isOpen = async () => (await machine.listening(id)).some(({ port }) => port === 80);
      await until(isOpen, 'Nobody opens the port');
      const talk = async () => {
        const { readable, writable } = await machine.connect(id, 80, { loopback: true });
        const [reader, writer] = [readable.getReader(), writable.getWriter()];
        const say = async (text: string) => {
          await writer.write(encode(text));
          const { value } = await reader.read();
          return value && new TextDecoder().decode(value);
        };
        return { say, reader, writer };
      };
      const open = await talk();
      expectEqual(await open.say('hello'), 'hello');
      const moment = await world.save();
      expectEqual(await open.say('still there?'), 'still there?');
      await world.restore(moment);
      const isBroken = await Promise.race([
        open.reader.read().then(({ done }) => done, () => true),
        sleep(5000).then(() => false),
      ]);
      expect(isBroken, 'The connection is still open');
      expect(await isOpen(), 'The port is closed');
      const again = await talk();
      expectEqual(await again.say('hello again'), 'hello again');
      await server.kill();
      expectEqual((await server.result()).code, 137);
    },
  },
};
