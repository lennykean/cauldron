// What the machine tells about everything that runs: `docker top`, `docker stats` and the live view.
// More cases for cases.ts, so they run in Node and in Chrome.
import type { Case } from './cases.ts';
import type { LivePicture, ProcessEvent, ProcessInfo } from '../src/machine.ts';
import { type Container, expect, expectEqual, inNetwork, type Sandbox, sleep, until, volume } from './sandbox.ts';

const SIGKILL = 9;

const byPid = (processes: ProcessInfo[]) => new Map(processes.map((process) => [process.pid, process]));

/** Follows the live view as the engine does, and keeps everything that happens. */
class Follower {
  readonly events: ProcessEvent[] = [];
  readonly pictures: LivePicture[] = [];
  readonly #sandbox: Sandbox;
  #next: number | undefined;

  constructor(sandbox: Sandbox) {
    this.#sandbox = sandbox;
  }

  async look(): Promise<LivePicture> {
    const picture = await this.#sandbox.machine.live(this.#next);
    this.#next = picture.next;
    this.events.push(...picture.events);
    this.pictures.push(picture);
    return picture;
  }

  /** Checks that the events between any two pictures explain the difference exactly. */
  check(): void {
    const key = ({ container, pid }: { container: string; pid: number }) => `${container} ${pid}`;
    for (const [index, { processes, events, missed }] of this.pictures.entries()) {
      expectEqual(missed, 0, 'What is missing');
      const before = this.pictures[index - 1];
      if (!before) continue;
      const alive = new Map(before.processes.filter(({ state }) => state !== 'Z').map((process) => [key(process), process.started]));
      for (const event of events) {
        if (event.type === 'fork') alive.set(key(event), event.time);
        else expect(alive.has(key(event)), `Something happens to a process that does not exist: ${JSON.stringify(event)}`);
        if (event.type === 'exit') alive.delete(key(event));
      }
      const now = processes.filter(({ state }) => state !== 'Z').map((process) => [key(process), process.started]);
      expectEqual(now.sort(), [...alive].sort(), `The processes in picture ${index}`);
    }
  }

  /** What happened to one process, without the times. */
  of(container: Container, pid: number): unknown[] {
    const own = this.events.filter((event) => event.container === container.spec.id && event.pid === pid);
    return own.map(({ time: _, container: __, pid: ___, ...rest }) => rest);
  }
}

export const liveCases: Record<string, Case> = {
  'docker top shows every program, and docker stats what they use': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', { networks: [inNetwork(1, 2)] });
      const { machine } = sandbox;
      const { id } = container.spec;
      await container.start(['sh', '-c', 'sleep 1000 & nc -lk -p 80 -e cat & /bin/true & exec tail -f /dev/null']);
      const list = async () => byPid(await machine.processes(id));
      const isThere = (processes: Map<number, ProcessInfo>) =>
        processes.get(1)?.name === 'tail' && processes.get(2)?.name === 'sleep' && processes.get(3)?.listening.length && processes.get(4)?.state === 'Z'
        // On a busy PC, they need a moment until they wait.
        && [2, 3].every((pid) => processes.get(pid)!.state === 'S');
      await until(async () => isThere(await list()), 'The programs do not start');
      const busy = await container.exec(['sh', '-c', 'while :; do :; done'], { user: 'nobody', terminal: { width: 80, height: 24 } });
      await until(async () => (await list()).get(5)?.name === 'sh', 'The loop does not start');

      const processes = await list();
      const [main, sleeper, server, ended, loop] = [...processes.values()];
      expectEqual([...processes.keys()], [1, 2, 3, 4, 5], 'The list of numbers');
      expectEqual([main, sleeper, server, ended, loop].map(({ parent, name, args, uid, terminal, threads }) => [parent, name, args.join(' '), uid, terminal, threads]), [
        [0, 'tail', 'tail -f /dev/null', 0, null, 1],
        [1, 'sleep', 'sleep 1000', 0, null, 1],
        [1, 'nc', 'nc -lk -p 80 -e cat', 0, null, 1],
        [1, 'true', '', 0, null, 1],
        [0, 'sh', 'sh -c while :; do :; done', 65534, 'pts/0', 1],
      ], 'What runs');
      expectEqual([sleeper.state, server.state, loop.state], ['S', 'S', 'R'], 'The states');
      expectEqual(server.listening, [{ protocol: 'tcp', address: '::', port: 80 }], 'The port of nc');
      expectEqual([main, sleeper, loop].map(({ listening }) => listening.length), [0, 0, 0], 'Ports of the others');
      expect(main.started <= sleeper.started && sleeper.started < loop.started, 'The start times are in the wrong order');
      expect(Math.abs(Date.now() - loop.started) < 20_000, 'The start time is wrong');

      // A program in an endless loop never calls the kernel. One that sleeps uses nothing.
      const [before, from] = [await list(), performance.now()];
      const first = await machine.usage(id);
      await sleep(500);
      const [after, took] = [await list(), performance.now() - from];
      const second = await machine.usage(id);
      const grown = (pid: number) => (after.get(pid)!.cpuTime - before.get(pid)!.cpuTime) / 1e6;
      expect(grown(5) > took * 0.9 && grown(5) < took * 1.1, `The loop ran for ${took} ms, and has used ${grown(5)} ms`);
      expectEqual(grown(2), 0, 'What sleep has used');
      const total = [...after.values()].reduce((sum, { cpuTime }) => sum + cpuTime, 0);
      expect(second.cpuTime >= total && second.cpuTime > first.cpuTime, 'The total is less than its parts');
      expectEqual(second.threads, 5, 'PIDS in docker stats');
      expect(second.memory > 0, 'The container uses no memory');
      expectEqual(second.networks.map(({ network }) => network), ['network1']);

      await busy.handle.signal(SIGKILL);
      await busy.result();
      expect((await machine.usage(id)).cpuTime >= second.cpuTime, 'The time of programs that have ended is gone');
    },
  },

  'a program can write a title over its arguments': {
    image: 'nginx',
    async run(sandbox) {
      const container = await sandbox.container('nginx');
      const master = await container.start(['nginx', '-g', 'daemon off;']);
      const commands = async () => (await sandbox.machine.processes(container.spec.id)).map(({ args }) => args.join(' '));
      // One for each CPU.
      const workers = Array(4).fill('nginx: worker process');
      const expected = JSON.stringify(['nginx: master process nginx -g daemon off;', ...workers]);
      await until(async () => JSON.stringify(await commands()) === expected, 'The titles do not appear');
      const { processes } = await sandbox.machine.live();
      // The port belongs to the first one that has the socket open.
      expectEqual(processes.map(({ user, listening }) => [user, listening.length > 0]), [['root', true], ...workers.map(() => ['nginx', false])]);
      await master.handle.signal(SIGKILL);
    },
  },

  'the live view has every process, however short': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const follower = new Follower(sandbox);
      const { events } = await follower.look();
      expectEqual(events, [], 'The first answer');
      const command = '/bin/true; /bin/false; (exit 7); sh -c "kill -9 \\$\\$"; exec cat';
      const main = await container.start(['sh', '-c', command], { input: true });
      await until(async () => (await sandbox.machine.processes(container.spec.id))[0]?.name === 'cat', 'cat does not start');
      const { processes } = await follower.look();
      const [cat] = processes;
      expectEqual([cat.container, cat.pid, cat.user, cat.args], [container.spec.id, 1, 'root', ['cat']]);
      const started = follower.events.find(({ pid }) => pid === 1)!;
      expectEqual(started.time, cat.started, 'When it started');
      await main.handle.endInput();
      await main.result();
      await follower.look();
      expectEqual(follower.of(container, 1), [
        { type: 'fork', parent: 0 },
        { type: 'exec', name: 'sh', command: `sh -c ${command}` },
        { type: 'exec', name: 'cat', command: 'cat' },
        { type: 'exit', code: 0 },
      ], 'What the main program did');
      const child = (code: number, ...program: string[]) => {
        const [name, command] = program;
        return [{ type: 'fork', parent: 1 }, ...(name ? [{ type: 'exec', name, command }] : []), { type: 'exit', code }];
      };
      expectEqual(follower.of(container, 2), child(0, 'true', '/bin/true'));
      expectEqual(follower.of(container, 3), child(1, 'false', '/bin/false'));
      expectEqual(follower.of(container, 4), child(7), 'A child without a program of its own');
      expectEqual(follower.of(container, 5), child(128 + SIGKILL, 'sh', 'sh -c kill -9 $$'), 'A child that was killed');
      const times = follower.events.map(({ time }) => time);
      expectEqual(times, times.toSorted((a, b) => a - b), 'The order of the events');
      follower.check();
    },
  },

  'the events of a container that is gone still belong to it': {
    image: 'alpine',
    async run(sandbox) {
      const follower = new Follower(sandbox);
      await follower.look();
      const run = async (command: string) => {
        const container = await sandbox.container('alpine', { networks: [inNetwork(1, 2)] });
        await (await container.start(['sh', '-c', command])).result();
        await container.remove();
        return container;
      };
      // They get the same number in the kernel, one after the other.
      const first = await run('nc -w 1 127.0.0.1 9; exit 3');
      const second = await run('exit 4');
      const { connections } = await follower.look();
      for (const [container, code] of [[first, 3], [second, 4]] as const) {
        expectEqual(follower.of(container, 1).at(-1), { type: 'exit', code }, 'The end of the main program');
        expectEqual(follower.of(container, 1).length, 3, 'The number of events');
      }
      expectEqual(connections.map(({ client, server, error }) => [client.container, client.pid, server.port, error]), [[first.spec.id, 2, 9, 'ECONNREFUSED']]);
      expectEqual((await follower.look()).connections, [], 'It is still there one answer later');
    },
  },

  'one answer has the latest events, and says how many are missing': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const { machine } = sandbox;
      const { next } = await machine.live();
      const run = await container.start(['sh', '-c', 'i=0; while [ $i -lt 510 ]; do (exit 3); i=$((i+1)); done']);
      await run.result();
      const { events, missed } = await machine.live(next);
      // 510 children that start and end, and the main program.
      expectEqual([events.length, missed], [1000, 2 * 510 + 3 - 1000], 'What is there, and what is missing');
      const { time: _, ...last } = events.at(-1)!;
      expectEqual(last, { container: container.spec.id, pid: 1, type: 'exit', code: 0 }, 'The last event');
    },
  },

  'every connection is there, however short': {
    image: 'alpine',
    async run(sandbox) {
      const [server, client] = await Promise.all([2, 3].map((host) => sandbox.container('alpine', { networks: [inNetwork(1, host)] })));
      const { machine } = sandbox;
      const main = await server!.start(['nc', '-lk', '-p', '80', '-e', 'true']);
      await until(async () => (await machine.processes(server!.spec.id))[0]?.listening.length, 'The server does not start');
      const follower = new Follower(sandbox);
      await follower.look();
      const run = await client!.start(['sh', '-c', 'i=0; while [ $i -lt 40 ]; do nc 172.18.0.2 80 < /dev/null; i=$((i+1)); done']);
      let isOver = false;
      const over = run.result().then(() => (isOver = true));
      while (!isOver) await Promise.all([follower.look(), sleep(20)]);
      await over;
      // Both ends have to close it, and the server is a little later.
      await until(async () => (await follower.look()).connections.length === 0, 'Some connections stay open');
      const ended = follower.pictures.flatMap(({ connections }) => connections).filter(({ closed }) => closed !== null);
      expectEqual(ended.length, 40, 'The number of connections that have ended');
      expectEqual(new Set(ended.map(({ id }) => id)).size, 40, 'The number of different ones');
      for (const { client: from, server: to, opened, closed, error } of ended) {
        expectEqual([from.container, to.container, to.port, error], [client!.spec.id, server!.spec.id, 80, null]);
        expect(from.pid! > 1 && to.pid === 1 && closed! >= opened, `A program is missing: ${from.pid} and ${to.pid}`);
      }
      follower.check();
      await main.handle.signal(SIGKILL);
      await main.result();
    },
  },

  'a name lookup is one connection, to a server outside': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', { networks: [inNetwork(1, 2, 'web')] });
      const { next } = await sandbox.machine.live();
      const { stdout } = await (await container.start(['nslookup', 'web'])).result();
      expect(stdout.includes('172.18.0.2'), `The lookup says: ${stdout}`);
      const { connections } = await sandbox.machine.live(next);
      const [lookup, ...others] = connections;
      expect(lookup && !others.length, `There are ${connections.length} connections`);
      const { protocol, client, server, sent, received, through } = lookup;
      const found = [protocol, client.container, server.container, server.address, server.port, through];
      expectEqual(found, ['udp', container.spec.id, null, '127.0.0.11', 53, null], 'The lookup');
      expect(sent > 0 && received > 0, `It has sent ${sent} bytes, and got ${received}`);
    },
  },

  'says what takes the room on the disk, also while it is in use': {
    image: 'alpine',
    disk: {},
    async run(sandbox) {
      const container = await sandbox.container('alpine', { mounts: [volume('MyData', '/data')] });
      const script = 'head -c 3000000 /dev/zero | tr "\\0" x > /data/large; echo mine > /own; sync; exec sleep 100 3>> /data/large';
      const running = await container.start(['sh', '-c', script]);
      const sizeOf = async (kind: string, id: string) => {
        const stored = (await sandbox.machine.stored())!;
        return stored.find((thing) => thing.kind === kind && thing.id === id)?.size ?? 0;
      };
      await until(async () => (await sizeOf('volume', 'MyData')) >= 3e6, 'The volume does not grow');
      const { id, image } = container.spec;
      const inVolume = await sizeOf('volume', 'MyData');
      expect(inVolume < 8e6, `The volume has ${inVolume} bytes`);
      expect((await sizeOf('container', id)) > 0, 'Nothing is there of the container');
      expect((await sizeOf('image', image)) > 0, 'Nothing is there of the image');
      const layers = (await sandbox.machine.stored())!.filter(({ kind }) => kind === 'layer');
      expect(layers.some(({ id, size }) => /^sha256:[0-9a-f]{64}$/.test(id) && size > 1e6), `The layers are ${JSON.stringify(layers)}`);
      await sandbox.machine.kill(id, 1, SIGKILL);
      await running.result();
      return `${inVolume} bytes for a file of 3000000`;
    },
  },

  'the live view goes on while many processes start and end': {
    image: 'alpine',
    seconds: 60,
    async run(sandbox) {
      const follower = new Follower(sandbox);
      await follower.look();
      const loop = 'i=0; while [ $i -lt 40 ]; do /bin/true; (exit 3); i=$((i+1)); done';
      const containers = await Promise.all([1, 2, 3].map(() => sandbox.container('alpine')));
      const runs = await Promise.all(containers.map((container) => container.start(['sh', '-c', loop])));
      let isOver = false;
      const all = Promise.all(runs.map((running) => running.result())).then(() => (isOver = true));
      let lists = 0;
      while (!isOver) {
        await follower.look();
        const asked = await Promise.all(containers.map(({ spec }) => sandbox.machine.processes(spec.id)));
        // A container has its main program, and at most one child of it that has not ended.
        for (const processes of asked) expect(processes.filter(({ state }) => state !== 'Z').length <= 2, `Too many: ${JSON.stringify(processes)}`);
        lists += 1;
      }
      await all;
      expectEqual((await follower.look()).processes, [], 'What still runs');
      follower.check();
      const short = { type: 'exit', code: 0 };
      for (const container of containers) {
        for (let pid = 2; pid < 82; pid += 2) {
          expectEqual(follower.of(container, pid), [{ type: 'fork', parent: 1 }, { type: 'exec', name: 'true', command: '/bin/true' }, short], `Process ${pid}`);
          expectEqual(follower.of(container, pid + 1), [{ type: 'fork', parent: 1 }, { ...short, code: 3 }], `Process ${pid + 1}`);
        }
      }
      return `${follower.events.length} events in ${lists} answers`;
    },
  },
};
