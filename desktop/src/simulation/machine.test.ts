import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImageStep, Machine, PullMessage } from '@cauldron/api-client';
import catalog from './catalog.json' with { type: 'json' };
import { link } from './files.ts';
import { execute, readText, run, startKit, until } from './test-kit.ts';

const FAST = { speed: 20 };

test('pulls report every layer, and layers that are there are not downloaded again', async (t) => {
  const { docker } = await startKit(t, FAST);
  const pull = async (name: string) => {
    const messages: PullMessage[] = [];
    for await (const message of await docker.images.pull(name)) messages.push(message);
    return messages;
  };
  const first = await pull('nginx:alpine');
  const layers = new Set(first.filter(({ status }) => status === 'Pulling fs layer').map(({ id }) => id));
  assert.equal(layers.size, 8);
  for (const status of ['Downloading', 'Download complete', 'Extracting', 'Pull complete']) assert.ok(first.some((message) => message.status === status), status);
  assert.match(first.at(-1)!.status!, /^Status: Downloaded newer image for nginx:alpine/);
  // Both are made on Alpine 3.23.
  const second = await pull('httpd:alpine');
  assert.ok(second.some(({ status }) => status === 'Pull complete'));

  const [image] = await docker.images.list({ filters: { reference: ['nginx:alpine'] } });
  const history: ImageStep[] = await docker.images.history('nginx:alpine');
  assert.ok(history.some(({ CreatedBy }) => CreatedBy.startsWith('CMD ["nginx" "-g" "daemon off;"]')));
  assert.equal(history.reduce((sum, { Size }) => sum + Size, 0), image!.Size);

  await assert.rejects(pull('nginx:1.2.3'), /not in the stand-in/);
  await assert.rejects(pull('no/such'), /pull access denied/);
});

test('every image of the catalog can be pulled and started', async (t) => {
  const { docker } = await startKit(t, { speed: 50 });
  /** What still runs after a while. All others have nothing to do without a terminal. */
  const servers: Record<string, string> = {
    caddy: 'caddy run --config /etc/caddy/Caddyfile --adapter caddyfile', httpd: 'httpd-foreground', mariadb: 'mariadbd', memcached: 'memcached',
    nginx: 'nginx: master process nginx -g daemon off;', postgres: 'postgres', redis: 'redis-server *:6379', whoami: '/whoami',
  };
  await Promise.all(
    catalog.images.map(async ({ names: [name = ''] }) => {
      for await (const _ of await docker.images.pull(name));
      const { Id } = await docker.containers.create({ Image: name, Env: ['MARIADB_ROOT_PASSWORD=x', 'POSTGRES_PASSWORD=x'] });
      await docker.containers.start(Id);
      const command = Object.entries(servers).find(([server]) => name.includes(`/${server}:`))?.[1];
      if (command) await until(async () => (await docker.containers.top(Id)).Processes[0]?.at(-1) === command);
      else assert.equal((await docker.containers.wait(Id)).StatusCode, 0, name);
    }),
  );
});

test('containers start, stop and restart, with their exit codes', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine', 'nginx:alpine'] });
  const { docker } = kit;
  const id = await run(kit, 'web', 'nginx:alpine');
  const [container] = await docker.containers.list();
  assert.equal(container!.State, 'running');
  await until(async () => (await readText(await docker.containers.logs(id))).includes('start worker process 33'));
  await docker.containers.stop(id);
  assert.equal((await docker.containers.inspect(id)).State.ExitCode, 0, 'nginx ends properly');
  await docker.containers.restart(id);
  assert.equal((await docker.containers.inspect(id)).State.Running, true);
  await docker.containers.kill(id);
  assert.equal((await docker.containers.inspect(id)).State.ExitCode, 137);

  const script = 'echo to stdout; printf "\\033[31mred\\033[0m\\n" >&2; exit 3';
  const failed = await run(kit, 'failed', 'alpine', { Cmd: ['sh', '-c', script] });
  assert.equal((await docker.containers.wait(failed)).StatusCode, 3);
  const texts: Record<string, string> = {};
  for await (const { stream, data } of await docker.containers.logs(failed)) texts[stream] = new TextDecoder().decode(data);
  assert.deepEqual(texts, { stdout: 'to stdout\n', stderr: '\x1b[31mred\x1b[0m\n' });

  const wrong = await docker.containers.create({ name: 'wrong', Image: 'alpine', Cmd: ['nope'] });
  await assert.rejects(docker.containers.start(wrong.Id), /exec: "nope": executable file not found in \$PATH/);
  // `sh` is process 1 and has no handler for SIGTERM, so it takes the whole time.
  const stubborn = await run(kit, 'stubborn', 'alpine', { Cmd: ['sleep', '1000'] });
  await docker.containers.stop(stubborn, { timeout: 1 });
  assert.equal((await docker.containers.inspect(stubborn)).State.ExitCode, 137);
});

test('a health check decides whether a container is healthy', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['redis:alpine', 'alpine'] });
  const { docker } = kit;
  const health = async (id: string) => (await docker.containers.inspect(id)).State.Health?.Status;
  const Interval = 100_000_000;
  const good = await run(kit, 'good', 'redis:alpine', { Healthcheck: { Test: ['CMD-SHELL', 'redis-cli ping'], Interval } });
  await until(async () => (await health(good)) === 'healthy');
  const bad = await run(kit, 'bad', 'alpine', { Cmd: ['sleep', '1000'], Healthcheck: { Test: ['CMD', 'false'], Interval, Retries: 2 } });
  await until(async () => (await health(bad)) === 'unhealthy');
});

test('processes and their use of the machine', async (t) => {
  const kit = await startKit(t, { images: ['nginx:alpine', 'alpine'], cpus: 2 });
  const { cauldron, connection } = kit;
  const web = await run(kit, 'web', 'nginx:alpine');
  const busy = await run(kit, 'busy', 'alpine', { Cmd: ['sh', '-c', 'yes > /dev/null'], HostConfig: { Memory: 64 * 2 ** 20 } });
  const machine = await until(async () => {
    const machine: Machine = await cauldron.machine();
    return machine.processes.filter(({ container }) => container === web).length === 3 && machine;
  });
  const [master, ...workers] = machine.processes.filter(({ container }) => container === web);
  assert.deepEqual([master!.pid, master!.parent, master!.user, master!.listening], [1, 0, 'root', [{ protocol: 'tcp', address: '0.0.0.0', port: 80 }]]);
  assert.deepEqual(workers.map(({ parent, user, command }) => [parent, user, command]), Array(2).fill([1, 'nginx', 'nginx: worker process']));

  const get = async (path: string) => new Response((await connection.request({ method: 'GET', path: `/v1.45${path}` })).body as ReadableStream<Uint8Array<ArrayBuffer>>).json();
  const top = await get('/containers/web/top');
  assert.deepEqual(top.Titles, ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD']);
  assert.deepEqual(top.Processes[1].slice(0, 3), ['101', '30', '1']);
  // It uses a whole CPU. On a PC that is very busy, it takes a while until that is true for a whole second.
  const stats = await until(async () => {
    const stats = await get('/containers/busy/stats?stream=0');
    const { cpu_stats: now, precpu_stats: before } = stats;
    const share = (now.cpu_usage.total_usage - before.cpu_usage.total_usage) / (now.system_cpu_usage - before.system_cpu_usage);
    return share * now.online_cpus > 0.5 && stats;
  });
  assert.equal(stats.memory_stats.limit, 64 * 2 ** 20);
  assert.equal((await get('/containers/nope/top')).message, 'No such container: nope');
  assert.equal(stats.id, busy);
});

test('connections that are refused show up once', async (t) => {
  const kit = await startKit(t, { images: ['alpine'] });
  const lines = await kit.cauldron.followMachine({ interval: 50, signal: t.signal });
  const seen: Machine[] = [];
  void (async () => {
    for await (const line of lines) seen.push(line);
  })().catch(() => {});
  const id = await run(kit, 'app', 'alpine', { Cmd: ['sh', '-c', 'wget -T 1 http://127.0.0.1:5432; sleep 1000'] });
  const refused = await until(async () => seen.flatMap(({ connections }) => connections).find(({ error }) => error));
  assert.deepEqual([refused.error, refused.client.container, refused.server.container, refused.server.port, refused.closed], ['ECONNREFUSED', id, id, 5432, refused.opened]);
  const known = seen.length;
  await until(async () => seen.length > known + 3);
  assert.equal(seen.flatMap(({ connections }) => connections).filter(({ error }) => error).length, 1);
});

test('files of containers and volumes', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['nginx:alpine', 'alpine'] });
  const { cauldron, docker } = kit;
  const id = await run(kit, 'web', 'nginx:alpine', { HostConfig: { Mounts: [{ Type: 'volume', Source: 'pages', Target: '/usr/share/nginx/html' }] } });
  const read = async (place: { container: string } | { volume: string }, path: string) => new TextDecoder().decode(await cauldron.files.read(place, path));
  const root = await cauldron.files.list({ container: id }, '/');
  assert.deepEqual(root.find(({ name }) => name === 'etc')?.type, 'directory');
  assert.match(await read({ container: 'web' }, '/etc/nginx/nginx.conf'), /worker_processes {2}auto;/);
  const localtime = (await cauldron.files.list({ container: id }, '/var')).find(({ name }) => name === 'run');
  assert.deepEqual([localtime?.type, localtime?.targetType], ['symlink', 'directory']);
  // The volume got what the image has there.
  assert.deepEqual((await cauldron.files.list({ volume: 'pages' }, '/')).map(({ name }) => name), ['50x.html', 'index.html']);
  await cauldron.files.write({ volume: 'pages' }, '/new.txt', new TextEncoder().encode('new'));
  assert.equal(await read({ container: id }, '/usr/share/nginx/html/new.txt'), 'new');
  await cauldron.files.createFolder({ volume: 'pages' }, '/a/b');
  await cauldron.files.move({ volume: 'pages' }, '/new.txt', '/a/b/moved.txt');
  await cauldron.files.remove({ volume: 'pages' }, '/a');
  await assert.rejects(read({ volume: 'pages' }, '/a/b/moved.txt'), { status: 404 });
  await assert.rejects(cauldron.files.list({ container: id }, '/etc/passwd'), { status: 409 });
  await assert.rejects(cauldron.files.list({ volume: 'nope' }, '/'), { status: 404 });

  const reader = await run(kit, 'reader', 'alpine', { Cmd: ['sleep', '1000'], HostConfig: { Mounts: [{ Type: 'volume', Source: 'pages', Target: '/pages', ReadOnly: true }] } });
  const failed = await execute(kit, reader, ['touch', '/pages/x']);
  assert.deepEqual(failed, { stdout: '', stderr: 'touch: /pages/x: Read-only file system\n', code: 1 });
  await docker.containers.remove(reader, { force: true });
});

test('programs in a container that runs', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine', 'debian:stable-slim'] });
  const id = await run(kit, 'box', 'alpine', { Cmd: ['sleep', '1000'], Env: ['COLOR=red'] });
  const sh = async (script: string, input?: string) => execute(kit, id, ['sh', '-c', script], { input });
  assert.deepEqual(await sh('echo $COLOR | tr a-z A-Z; exit 7'), { stdout: 'RED\n', stderr: '', code: 7 });
  assert.equal((await sh('cat > /tmp/a && wc -c < /tmp/a', 'twelve bytes')).stdout.trim(), '12');
  assert.equal((await sh('for i in 1 2 3; do echo "$((i * i))"; done | paste -s 2>/dev/null || true; x=5; while [ $x -gt 3 ]; do x=$((x - 1)); echo $x; done')).stdout, '4\n3\n');
  assert.equal((await sh('nope')).stderr, 'sh: nope: not found\n');
  assert.equal((await execute(kit, id, ['id', '-u'], { User: '1000' })).stdout, '1000\n');
  assert.match((await sh('ps')).stdout, /^PID {3}USER {5}TIME {2}COMMAND\n +1 root {6}0:00 sleep 1000\n/);

  const debian = await run(kit, 'debian', 'debian:stable-slim', { Cmd: ['sleep', '1000'] });
  assert.match((await execute(kit, debian, ['bash', '-c', 'ls /nope; nope'])).stderr, /^ls: cannot access '\/nope': No such file or directory\nbash: line 1: nope: command not found\n$/);
  // How the editor opens a terminal.
  const { Id } = await kit.docker.exec.create(debian, { Cmd: ['sh', '-c', 'if [ -x /bin/bash ]; then exec /bin/bash; else exec /bin/sh; fi'], Tty: true, AttachStdin: true, AttachStdout: true, AttachStderr: true });
  const { input, output } = await kit.docker.exec.start(Id, { tty: true });
  const writer = input.getWriter();
  const lines = ['cd /etc', 'echo in $PWD', 'exit'];
  let text = '';
  for await (const { data } of output) {
    text += new TextDecoder().decode(data);
    if (text.endsWith('# ')) await writer.write(new TextEncoder().encode(`${lines.shift()}\r`));
  }
  assert.match(text, /root@[0-9a-f]{12}:\/# cd \/etc\r\nroot@[0-9a-f]{12}:\/etc# echo in \$PWD\r\nin \/etc\r\n/);
});

test('the editor compares mounted files and replaces whole folders in the stand-in', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine'] });
  const { files } = kit.cauldron;
  const { runtime } = kit.machine;
  const notes = { volume: 'notes' };
  const desk = { container: await run(kit, 'desk', 'alpine', {
    Cmd: ['sleep', '1000'], HostConfig: { Binds: ['notes:/srv/open', 'notes:/second:ro'] },
  }) };
  const data = new TextEncoder();
  await files.createFolder(notes, '/book');
  await files.createFolder(notes, '/old');
  await files.write(notes, '/book/today', data.encode('new'));
  await files.write(notes, '/old/yesterday', data.encode('previous'));
  const tree = kit.machine.kernel.volume('notes');
  tree.set(['entry'], link('book'), 0);
  tree.set(['alias'], link('./book'), 0);
  assert.equal(await runtime.compareFiles(notes, '/book', desk, '/srv/open/entry'), 'same');
  assert.equal(await runtime.compareFiles(desk, '/srv/open/alias', notes, '/entry'), 'same');
  assert.equal(await runtime.compareFiles(notes, '/book', desk, '/srv/open/entry/copy'), 'overlap');
  assert.equal(await runtime.compareFiles(notes, '/book/today', desk, '/srv/open/book/today'), 'same');
  assert.equal(await runtime.compareFiles(desk, '/srv', notes, '/copy'), 'overlap');
  assert.equal(await runtime.compareFiles(notes, '/book/today', desk, '/srv'), 'overlap');
  assert.equal(await runtime.compareFiles(notes, '/book', desk, '/srv/open/book/copy'), 'overlap');
  assert.equal(await runtime.compareFiles(notes, '/book', notes, '/old'), 'rename');
  assert.equal(await runtime.compareFiles(notes, '/book', desk, '/tmp/new'), 'copy');
  await assert.rejects(runtime.compareFiles(desk, '/second/book', notes, '/new', true), { kind: 'readOnly' });
  await assert.rejects(runtime.moveFile(notes, '/book', '/old', 'refuse'), /exists/i);
  await runtime.moveFile(notes, '/book', '/old', 'exchange');
  assert.deepEqual((await files.list(notes, '/book')).map(file => file.name), ['yesterday']);
  assert.deepEqual((await files.list(notes, '/old')).map(file => file.name), ['today']);
  assert.deepEqual(await files.read(notes, '/old/today'), data.encode('new'));
  assert.deepEqual(await files.read(notes, '/book/yesterday'), data.encode('previous'));
  // The source folder need not have changed in the same second as the copy.
  tree.set(['book'], { ...tree.get(['book'])!, modified: 123000 }, 123000);
  await files.copy(notes, '/book', desk, '/tmp/spare');
  assert.equal((await files.stat(desk, '/tmp/spare')).modified, 123000);
  assert.deepEqual(await files.read(desk, '/tmp/spare/yesterday'), data.encode('previous'));
});

test('the editor checks the mounts before removing or moving a container folder', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine'] });
  const { files } = kit.cauldron;
  const desk = { container: await run(kit, 'desk', 'alpine', {
    Cmd: ['sleep', '1000'], HostConfig: { Binds: ['notes:/srv/mounted'] },
  }) };
  const data = new TextEncoder().encode('keep');
  await files.write(desk, '/srv/aaa', data);
  await files.write(desk, '/srv/mounted/item', data);
  const mounts = t.mock.method(kit.machine.runtime, 'editFiles');
  await files.createFolder(desk, '/tmp/first');
  await files.move(desk, '/tmp/first', '/tmp/second');
  await files.remove(desk, '/tmp/second');
  assert.equal(mounts.mock.callCount(), 0);
  await assert.rejects(files.remove(desk, '/srv', { checkMounts: true }), /mounted/);
  await assert.rejects(files.move(desk, '/srv', '/tmp/third', { overwrite: true }), /mounted/);
  assert.equal(mounts.mock.callCount(), 2);
  assert.deepEqual(await files.read(desk, '/srv/aaa'), data);
  assert.deepEqual(await files.read(desk, '/srv/mounted/item'), data);
});

test('a mounted file cannot replace an old copy before the editor learns that it cannot move', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine'] });
  const { files } = kit.cauldron;
  const desk = { container: await run(kit, 'desk', 'alpine', { Cmd: ['sleep', '1000'] }) };
  const disk = { volume: 'disk' };
  await kit.docker.volumes.create({ Name: disk.volume });
  const current = new TextEncoder().encode('current'), prior = new TextEncoder().encode('prior');
  await files.write(desk, '/tmp/note', current);
  await files.write(disk, '/copy', prior);

  const { runtime } = kit.machine;
  const edit = runtime.editFiles.bind(runtime);
  // Here a file of the container stands for a single mounted file.
  runtime.editFiles = async (place, path, action) => {
    const mounted = '/tmp/note';
    if (path === mounted || (typeof action === 'object' && 'exchangeWith' in action && action.exchangeWith === mounted)) return mounted;
    return edit(place, path, action);
  };
  const stage = t.mock.method(runtime, 'writeFiles');
  await assert.rejects(files.copy(desk, '/tmp/note', disk, '/copy', { move: true, overwrite: true }), /mounted/);
  await assert.rejects(files.copy(disk, '/copy', desk, '/tmp/note', { overwrite: true }), /mounted/);
  assert.deepEqual(await files.read(disk, '/copy'), prior);
  assert.deepEqual(await files.read(desk, '/tmp/note'), current);
  assert.equal(stage.mock.callCount(), 0);
});

test('a missing editor capability leaves no staged copy at a free name', async (t) => {
  const kit = await startKit(t, { ...FAST, images: ['alpine'] });
  const { files } = kit.cauldron;
  const desk = { container: await run(kit, 'desk', 'alpine', { Cmd: ['sleep', '1000'] }) };
  const disk = { volume: 'disk' };
  await kit.docker.volumes.create({ Name: disk.volume });
  await files.write(disk, '/note', new TextEncoder().encode('save'));
  const { runtime } = kit.machine;
  runtime.editFiles = async () => { throw new Error('Cannot check mounts'); };
  const stage = t.mock.method(runtime, 'writeFiles');
  const before = await files.list(desk, '/tmp');
  await assert.rejects(files.copy(disk, '/note', desk, '/tmp/free'), /Cannot check mounts/);
  assert.deepEqual(await files.list(desk, '/tmp'), before);
  assert.equal(stage.mock.callCount(), 0);
});
