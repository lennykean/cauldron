// The entry point, in Node and in Chrome: its worker is killed and another one takes over, and
// clients come and go.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createFolder, filesIn, removeFolders } from '#connect';
import { platform } from '#platform';
import { DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { createStandIns } from '../../web/stand-ins.ts';
import { collect, connectTo, disconnect, eventually, text } from '../client/support.ts';
import { additionsOf, networkOf, watchedParts } from './support.ts';

const folder = await createFolder();
const Image = 'alpine:3.20.5';

/** What clients hear about the network while nobody uses a bridge. */
const nothing = { origin: globalThis.origin ?? null, own: false, bridge: null, ports: [], refused: [] };

after(async () => {
  await disconnect();
  await removeFolders();
});

test('the host has files', async () => {
  const cauldron = await Cauldron.start({ folder: await createFolder() });
  const { files } = await additionsOf(cauldron);
  const host = { host: true } as const;
  assert.deepEqual((await files.list(host, '/')).map(({ name }) => name), ['root']);
  await files.createFolder(host, '/root/.aws');
  await files.write(host, '/root/.aws/credentials', new TextEncoder().encode('secret'));
  assert.equal(new TextDecoder().decode(await files.read(host, '/root/.aws/credentials')), 'secret');
  cauldron.stop();
});

test('containers come back after the worker was killed', async () => {
  const first = await Cauldron.start({ folder });
  let docker = await connectTo(first);
  await docker.networks.create({ Name: 'net' });
  await docker.volumes.create({ Name: 'data', Labels: { color: 'red' } });
  const restart = (Name: 'no' | 'always') => ({ RestartPolicy: { Name }, NetworkMode: 'net', Binds: ['data:/data'] });
  for (const name of ['no', 'always'] as const) {
    await docker.containers.create({ name, Image, Cmd: ['sh', '-c', 'echo hello; sleep 1000'], HostConfig: restart(name) });
    await docker.containers.start(name);
  }
  await eventually('the output', async () => text(await collect(await docker.containers.logs('no'))) === 'hello\n');
  const { ID } = await docker.info();
  const events = await docker.events();

  // Nobody says goodbye.
  first.stop();
  await assert.rejects(collect(events), { name: 'ConnectionError' });

  const second = await Cauldron.start({ folder });
  docker = await connectTo(second);
  assert.equal((await docker.info()).ID, ID);
  const { State: lost } = await docker.containers.inspect('no');
  assert.equal(`${lost.Status} ${lost.ExitCode}`, 'exited 255');
  assert.equal(text(await collect(await docker.containers.logs('no'))), 'hello\n');
  await eventually('the restart', async () => (await docker.containers.inspect('always')).State.Running);
  await eventually('the output', async () => text(await collect(await docker.containers.logs('always'))) === 'hello\nhello\n');
  assert.equal((await docker.volumes.inspect('data')).Labels!.color, 'red');
  assert.deepEqual(Object.keys((await docker.networks.inspect('net')).Containers!).length, 1);

  // A removed container leaves no files behind.
  for (const name of ['no', 'always']) await docker.containers.remove(name, { force: true });
  second.stop();
  assert.deepEqual((await filesIn(folder)).sort(), ['closed', 'engine-0', 'engine-1', 'logins-0', 'logins-1']);
});

test('whoever leaves while a file opens leaves nothing open', async () => {
  const cauldron = await Cauldron.start({ folder: await createFolder() });
  const docker = await connectTo(cauldron);
  for (let index = 0; index < 40; index++) {
    const name = `web-${index}`;
    await docker.containers.create({ name, Image, Cmd: ['true'] });
    // This opens the files of the log for the first time.
    const abort = new AbortController();
    const logs = docker.containers.logs(name, { signal: abort.signal }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, index % 8));
    abort.abort();
    await logs;
    // Starting needs them as well.
    await docker.containers.start(name);
  }
  cauldron.stop();
});

test('two engines cannot use the same storage', async () => {
  const first = await Cauldron.start({ folder });
  await assert.rejects(Cauldron.start({ folder }), /in use/);
  await (await connectTo(first)).ping();
  first.stop();
});

test('clients can connect while everything still loads', async () => {
  const engine = Cauldron.open({ folder });
  let isReady = false;
  void engine.ready.then(() => (isReady = true));
  const { port } = await engine.connect();
  const docker = new DockerClient(new MessageConnection(messagePortChannel(port)));
  const ping = docker.ping();
  assert.equal(isReady, false);
  await ping;
  assert.equal(isReady, true);

  // This one cannot start, and its client learns that nobody will answer.
  const other = Cauldron.open({ folder });
  const connection = await other.connect();
  const waiting = new DockerClient(new MessageConnection(messagePortChannel(connection.port))).ping();
  await assert.rejects(waiting, { name: 'ConnectionError' });
  await assert.rejects(other.ready, /in use/);
  engine.stop();
});

test('stopping early ends everything that waits', async () => {
  const engine = Cauldron.open({ folder });
  const { port } = await engine.connect();
  const waiting = new DockerClient(new MessageConnection(messagePortChannel(port))).ping();
  engine.stop();
  await assert.rejects(waiting, { name: 'ConnectionError' });
  await assert.rejects(engine.ready, /has stopped/);
  // Nobody else has to wait for the folder.
  const next = await Cauldron.start({ folder });
  await (await connectTo(next)).ping();
  next.stop();
});

test('the bridge is there before containers start again', async () => {
  const calls: string[] = [];
  const first = await Cauldron.start({ folder, parts: await watchedParts(calls) });
  const docker = await connectTo(first);
  await docker.containers.create({ name: 'again', Image, Cmd: ['sleep', '1000'], HostConfig: { RestartPolicy: { Name: 'always' } } });
  await docker.containers.start('again');
  // A client can turn it on, too.
  const network = await networkOf(first);
  await network.useBridge({ token: 'secret' });
  assert.equal((await network.inspect()).bridge?.status, 'connecting');
  first.stop();

  calls.length = 0;
  const second = Cauldron.open({ folder, parts: await watchedParts(calls) });
  let next = await connectTo(second);
  await eventually('the restart', async () => (await next.containers.inspect('again')).State.Running);
  assert.deepEqual(calls, ['useBridge {"token":"secret"}', 'start']);
  second.stop();

  // What the page asks for counts more than what it was before.
  calls.length = 0;
  const third = Cauldron.open({ folder, parts: await watchedParts(calls) });
  await third.useBridge(null);
  next = await connectTo(third);
  await eventually('the restart', async () => (await next.containers.inspect('again')).State.Running);
  assert.deepEqual(calls, ['useBridge {"token":"secret"}', 'useBridge null', 'start']);
  assert.deepEqual(await (await networkOf(third)).inspect(), nothing);
  await next.containers.remove('again', { force: true });
  third.stop();
  assert.ok(!(await filesIn(folder)).includes('bridge'));
});

test('clients follow the bridge', async () => {
  const engine = await Cauldron.start({ folder, parts: await watchedParts([]) });
  const network = await networkOf(engine);
  const news = (await network.follow()).getReader();
  assert.deepEqual((await news.read()).value, nothing);
  await network.useBridge({ token: 'secret', url: 'ws://127.0.0.1:9000/' });
  const { bridge } = (await news.read()).value!;
  assert.deepEqual([bridge?.status, bridge?.url], ['connecting', 'ws://127.0.0.1:9000/']);
  await engine.useBridge(null);
  assert.equal((await news.read()).value?.bridge, null);
  await news.cancel();
  await assert.rejects(network.useBridge({ token: '' }), { status: 400 });
  await assert.rejects(network.useBridge({ token: 'secret', url: 'http://127.0.0.1/' }), { status: 400 });
  engine.stop();

  const without = await Cauldron.start({ folder });
  await assert.rejects((await networkOf(without)).useBridge({ token: 'secret' }), { status: 501 });
  without.stop();
});

test('a port that a client has opened opens again when the page comes back', async () => {
  const calls: string[] = [];
  /** What the machine is told until `use` is through. */
  const open = async (use: (network: Awaited<ReturnType<typeof networkOf>>) => Promise<void>) => {
    calls.length = 0;
    const engine = await Cauldron.start({ folder, parts: await watchedParts(calls) });
    await use(await networkOf(engine));
    engine.stop();
    return calls.join('\n');
  };
  const opened = await open(async (network) => {
    // The machine of this test always takes the next number.
    assert.equal(await network.openPort('db', 5432), 5433);
    assert.equal(await network.openPort('web', 80), 81);
    assert.equal(await network.openPort('db', 5432), 5433);
    await assert.rejects(network.openPort('nobody', 80), { status: 404, message: 'No such container: nobody' });
    await assert.rejects(network.openPort('web', 65_536), { status: 400 });
  });
  assert.equal(opened, 'openPort "db" 5432\nopenPort "web" 80\nopenPort "db" 5432\nopenPort "nobody" 80');
  const [db, web] = [{ container: 'db', port: 5432, hostPort: 5433 }, { container: 'web', port: 80, hostPort: 81 }];
  const again = await open(async (network) => network.closePort('db', 5432));
  assert.equal(again, `openPortsAgain ${JSON.stringify([web, db])}\nclosePort "db" 5432`);
  assert.equal(await open(async (network) => network.closePort('web', 80)), `openPortsAgain ${JSON.stringify([web])}\nclosePort "web" 80`);
  assert.equal(await open(async () => {}), '');
  assert.ok(!(await filesIn(folder)).includes('ports'));
});

test('when the engine breaks, everybody hears it', async () => {
  const { startWorker } = platform;
  let breakIt!: (error: Error) => void;
  platform.startWorker = () => {
    const worker = startWorker();
    return { ...worker, onError: (handler) => worker.onError((breakIt = handler)) };
  };
  const broken: string[] = [];
  const engine = await Cauldron.start({ folder, onBroken: ({ message }) => broken.push(message) }).finally(() => (platform.startWorker = startWorker));
  const events = await (await connectTo(engine)).events();
  breakIt(new Error('out of memory'));
  breakIt(new Error('and again'));
  await assert.rejects(collect(events), { name: 'ConnectionError' });
  assert.deepEqual(broken, ['out of memory']);
  await assert.rejects(engine.accept('anybody', new MessageChannel().port1), /has stopped/);
  // Another one goes on with what is stored.
  const next = await Cauldron.start({ folder });
  await (await connectTo(next)).ping();
  next.stop();
});

test('nonsense ends the connection, but not the engine', async () => {
  const engine = await Cauldron.start({ folder });
  const { port } = await engine.connect();
  const connection = new MessageConnection(messagePortChannel(port));
  const events = new DockerClient(connection).events();
  await events;
  port.postMessage({ type: 'request', id: -1 });
  await assert.rejects(collect(await events), { name: 'ConnectionError' });
  await assert.rejects(new DockerClient(connection).ping(), { name: 'ConnectionError' });
  await (await connectTo(engine)).ping();
  engine.stop();
});

test('many clients and requests at the same time', async () => {
  const engine = await Cauldron.start({ folder });
  const docker = await connectTo(engine);
  await docker.containers.create({ name: 'chatty', Image, Cmd: ['sh', '-c', 'yes 0123456 | head -c 3000000; sleep 1000'] });
  await docker.containers.start('chatty');
  const sizes = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const abort = new AbortController();
      const client = await connectTo(engine);
      let size = 0;
      try {
        for await (const { data } of await client.containers.logs('chatty', { follow: true, signal: abort.signal })) if ((size += data.length) >= 3_000_000) abort.abort();
      } catch (error) {
        assert.equal((error as Error).name, 'AbortError');
      }
      return size;
    }),
  );
  assert.deepEqual([...new Set(sizes)], [3_000_000]);
  engine.stop();
});

test('losing the machine marks a running container as ended by the engine, not exit 255', async (t) => {
  const dir = await createFolder();
  const { runtime, images } = await createStandIns();
  const dropped = new Set<string>();
  const drop = Promise.withResolvers<void>();
  const wrapped = new Proxy(runtime, {
    get(target, name) {
      if (name === 'start') {
        return async (spec: Parameters<typeof target.start>[0]) => {
          const process = await target.start(spec);
          if (!dropped.has(spec.id)) return process;
          return new Proxy(process, {
            get(proc, prop) {
              if (prop === 'exit') return () => drop.promise.then(() => Promise.reject(new Error('machine worker ended')));
              const value = Reflect.get(proc, prop, proc);
              return typeof value === 'function' ? value.bind(proc) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const first = await Cauldron.start({ folder: dir, parts: { runtime: wrapped, images } });
  t.after(() => first.stop());
  const docker = await connectTo(first);
  const { Id: lostId } = await docker.containers.create({ name: 'lost', Image, Cmd: ['sh', '-c', 'sleep 1000'], HostConfig: { RestartPolicy: { Name: 'no' } } });
  const { Id: alwaysId } = await docker.containers.create({ name: 'always-lost', Image, Cmd: ['sh', '-c', 'echo back; sleep 1000'], HostConfig: { RestartPolicy: { Name: 'always' } } });
  await docker.containers.create({ name: 'failed', Image, Cmd: ['sh', '-c', 'exit 255'], HostConfig: { RestartPolicy: { Name: 'no' } } });
  dropped.add(lostId);
  dropped.add(alwaysId);
  await docker.containers.start('lost');
  await docker.containers.start('always-lost');
  await docker.containers.start('failed');
  await eventually('failed exits 255', async () => !(await docker.containers.inspect('failed')).State.Running);

  // Machine worker dies before the engine worker saves shutdown.
  drop.resolve();
  await eventually('lost exits after machine drop', async () => !(await docker.containers.inspect('lost')).State.Running);
  await eventually('always-lost exits without restarting on dead machine', async () => (await docker.containers.inspect('always-lost')).State.Status === 'exited');
  const lostBefore = (await docker.containers.inspect('lost')).State;
  const alwaysBefore = (await docker.containers.inspect('always-lost')).State;
  const failedBefore = (await docker.containers.inspect('failed')).State;
  assert.equal(lostBefore.EndedBy, 'engine');
  assert.equal(alwaysBefore.EndedBy, 'engine');
  assert.equal(failedBefore.EndedBy, undefined);
  assert.equal(failedBefore.ExitCode, 255);
  first.stop();

  const second = await Cauldron.start({ folder: dir });
  t.after(() => second.stop());
  const next = await connectTo(second);
  const lostAfter = (await next.containers.inspect('lost')).State;
  const failedAfter = (await next.containers.inspect('failed')).State;
  assert.equal(lostAfter.EndedBy, 'engine');
  assert.equal(failedAfter.EndedBy, undefined);
  assert.equal(failedAfter.ExitCode, 255);
  await eventually('always-lost restarts on next boot', async () => (await next.containers.inspect('always-lost')).State.Running);
});

test('closing during opening records an opening close after a crash, a ready close after a clean close, and nothing after a failed open', async () => {
  const dir = await createFolder();
  const { noteClosing, startWorker } = platform;
  let firePageHide: (() => void) | undefined;
  let listened = 0;
  let unlistened = 0;
  const seenOpenings: (readonly string[] | undefined)[] = [];
  platform.noteClosing = (target, opening) => {
    listened += 1;
    seenOpenings.push(opening);
    let active = true;
    firePageHide = () => {
      if (active) platform.noteClosed(target, opening);
    };
    return () => {
      if (!active) return;
      active = false;
      unlistened += 1;
    };
  };
  try {
    // 1. After a prior crash (wasClosed === false), noteClosing arms immediately with this opening's ID (not ready),
    //    so an early pagehide can take back only this opening's own count and never erases earlier crashes.
    const afterCrash = Cauldron.open({ folder: dir });
    await eventually('opening noteClosing registered', () => listened === 1);
    assert.ok(Array.isArray(seenOpenings[0]) && seenOpenings[0].length === 1, 'opening close must record this opening ID');
    firePageHide?.();
    assert.deepEqual(platform.wasClosed(dir), seenOpenings[0], 'pagehide during open after crash writes opening IDs, not ready');
    await afterCrash.ready;
    assert.equal(listened, 2, 'opening switches to a ready closing listener once open succeeds');
    assert.equal(seenOpenings[1], undefined, 'ready listener writes a ready close');
    assert.equal(unlistened, 1, 'opening listener was removed when switching to ready');
    afterCrash.stop();
    assert.equal(unlistened, 2, 'stop removes the ready closing listener');
    assert.equal(platform.wasClosed(dir), 'ready');

    // 2. After a clean close (wasClosed === 'ready'), noteClosing is armed immediately as ready so a reload mid-open
    //    preserves the clean close.
    platform.noteClosed(dir);
    const opening = Cauldron.open({ folder: dir });
    await eventually('ready noteClosing registered during open', () => listened === 3);
    assert.equal(seenOpenings[2], undefined, 'after clean close, opening listener records ready');
    firePageHide?.();
    assert.equal(platform.wasClosed(dir), 'ready', 'pagehide during open after clean close marks ready');
    await opening.ready;
    opening.stop();
    assert.equal(unlistened, 3, 'stop removes the closing listener');
    assert.equal(platform.wasClosed(dir), 'ready');

    // 3. If opening fails after a clean close, noteClosing is removed so a subsequent pagehide does NOT mask the crash.
    platform.noteClosed(dir);
    platform.startWorker = () => {
      let onErr: ((error: Error) => void) | undefined;
      return {
        post: () => queueMicrotask(() => onErr?.(new Error('boom during open'))),
        listen: () => {},
        close: () => {},
        onError: (handler) => (onErr = handler),
        terminate: () => {},
      };
    };
    const broken = Cauldron.open({ folder: dir });
    await assert.rejects(broken.ready, /boom during open/);
    assert.equal(unlistened, 4, 'failed open must unregister noteClosing');
    firePageHide?.();
    assert.equal(platform.wasClosed(dir), false, 'pagehide after failed open must not mark closed');
  } finally {
    platform.noteClosing = noteClosing;
    platform.startWorker = startWorker;
  }
});
