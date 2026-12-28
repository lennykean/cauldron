import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { headerOf, HttpClient, readAll, serveHttp, type HeaderList } from './http.ts';
import { RedisClient } from './programs/redis.ts';
import { execute, readText, run, startKit, until, type Kit } from './test-kit.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const logs = async ({ docker }: Kit, id: string) => readText(await docker.containers.logs(id));
const listening = ({ machine }: Kit, id: string, port: number) => until(() => machine.network.listening(id).some((entry) => entry.port === port));

async function project({ docker, cauldron }: Kit, yaml: Uint8Array) {
  const place = { volume: 'source' };
  await docker.volumes.create({ Name: place.volume });
  await cauldron.files.write(place, '/compose.yaml', yaml);
  return { ...place, folder: '/' };
}

test('Compose reads the Awesome Compose Gitea and PostgreSQL services without pulling or starting them', async (t) => {
  const kit = await startKit(t);
  const { cauldron: { projects }, docker } = kit;
  const file = new URL('../../../examples/gitea-postgres/compose.yaml', import.meta.url);
  const place = await project(kit, await readFile(file));
  const { problems, services } = await projects.check(place);
  assert.deepEqual(problems, []);
  assert.deepEqual(services.map(({ name, image, enabled, ports }) => [name, image, enabled, ports]), [
    ['gitea', 'gitea/gitea:latest', true, [{ address: '', published: '3000', target: 3000, protocol: 'tcp' }]],
    ['db', 'postgres:alpine', true, []],
  ]);
  const { text } = await projects.config(place, { format: 'json' });
  const { gitea, db } = JSON.parse(text).services;
  assert.equal(gitea.environment.DB_HOST, 'db:5432');
  assert.deepEqual(db.expose, ['5432']);
  assert.equal(gitea.volumes[0].source, 'git_data');
  assert.equal(gitea.volumes[0].target, '/data');
  assert.equal(db.volumes[0].source, 'db_data');
  assert.equal(db.volumes[0].target, '/var/lib/postgresql');
  assert.deepEqual(await docker.images.list(), []);
  assert.deepEqual(await docker.containers.list({ all: true }), []);
});

/** HTTP as seen from a preview, outside the container network. */
async function get({ machine }: Kit, id: string, port: number, path = '/') {
  const { readable, writable } = await machine.network.connect(id, port);
  const writer = writable.getWriter();
  await writer.write(encode(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
  await writer.close();
  const text = await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  const [headers = '', ...body] = text.split('\r\n\r\n');
  return { status: Number(headers.split(' ')[1]), headers, body: body.join('\r\n\r\n') };
}

test('nginx and python -m http.server serve edits to the same mounted volume', async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['nginx:alpine', 'python:alpine'] });
  const web = await run(kit, 'web', 'nginx:alpine', { HostConfig: { Binds: ['pages:/usr/share/nginx/html'] } });
  const files = await run(kit, 'files', 'python:alpine', {
    Cmd: ['python', '-m', 'http.server'], WorkingDir: '/srv', HostConfig: { Binds: ['pages:/srv:ro'] },
  });
  await listening(kit, web, 80);
  await listening(kit, files, 8000);
  const write = (path: string, text: string) => kit.cauldron.files.write({ volume: 'pages' }, path, encode(text));
  await write('/asset.js', '42');
  assert.match((await get(kit, web, 80, '/asset.js')).headers, /Content-Type: application\/javascript/);
  assert.equal((await get(kit, web, 80, '/missing')).status, 404);
  assert.equal((await get(kit, files, 8000, '/missing')).status, 404);
  for (const text of ['first', 'edited']) {
    await write('/index.html', text);
    const page = await get(kit, web, 80);
    assert.equal(page.status, 200);
    assert.match(page.headers, /Server: nginx\/1\.\d+\.\d+/);
    assert.equal(page.body, text);
    assert.equal((await get(kit, files, 8000)).body, text);
  }
  assert.match(await logs(kit, web), /172\.\d+\.0\.1 - - \[.*\] "GET \/ HTTP\/1\.1" 200 6 "-" "-" "-"\n/);
  assert.match(await logs(kit, files), /172\.\d+\.0\.1 - - \[.*\] "GET \/ HTTP\/1\.1" 200 -\n/);
});

test('nginx forwards a POST body, streams the response and recovers when the upstream restarts', { timeout: 10_000 }, async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['nginx:alpine', 'alpine'] });
  const { docker, cauldron, machine } = kit;
  await docker.networks.create({ Name: 'http' });
  const upstream = await run(kit, 'upstream', 'alpine', { Cmd: ['sleep', '1000'], HostConfig: { NetworkMode: 'http' } });
  // The first bytes must arrive before the upstream finishes the response.
  const next = Promise.withResolvers<void>();
  const listen = () => machine.kernel.container(upstream).main!.listen(8080, (socket) => serveHttp(socket, async (request) => ({
    status: 200,
    body: async (send) => {
      if (request.body.length > 0) await send(request.body);
      await next.promise;
      await send(`${request.method} ${request.target}`);
    },
  })));
  listen();
  await docker.volumes.create({ Name: 'config' });
  await cauldron.files.write({ volume: 'config' }, '/default.conf', encode('server { listen 80; location / { proxy_pass http://upstream:8080; } }'));
  const proxy = await run(kit, 'proxy', 'nginx:alpine', { HostConfig: { NetworkMode: 'http', Binds: ['config:/etc/nginx/conf.d:ro'] } });
  await listening(kit, proxy, 80);
  const client = new HttpClient(await machine.kernel.container(proxy).main!.connect('localhost', 80));
  const body = encode('a\r\n\r\nb ✓');
  const headers: HeaderList = [['Host', 'localhost']];
  const answer = await client.request({ method: 'POST', target: '/path?q=1', headers, body });
  assert.equal(answer.status, 200);
  assert.equal(headerOf(answer.headers, 'transfer-encoding'), 'chunked');
  assert.deepEqual(await answer.read(), body);
  next.resolve();
  assert.equal(new TextDecoder().decode(await readAll(answer.read)), 'POST /path?q=1');
  await docker.containers.kill(upstream);
  const unavailable = await client.request({ target: '/', headers });
  assert.equal(unavailable.status, 502);
  await readAll(unavailable.read);
  await docker.containers.start(upstream);
  listen();
  const recovered = await client.request({ target: '/ready', headers });
  assert.equal(recovered.status, 200);
  assert.equal(new TextDecoder().decode(await readAll(recovered.read)), 'GET /ready');
  client.socket.close();
});

test('psql reaches PostgreSQL only on a shared network and reads the stored row after restart', async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['postgres:17-alpine'] });
  const { docker } = kit;
  await docker.networks.create({ Name: 'private' });
  const db = await run(kit, 'db', 'postgres:17-alpine', { Env: ['POSTGRES_PASSWORD=x'], HostConfig: { NetworkMode: 'private' } });
  const client = await run(kit, 'client', 'postgres:17-alpine', { Cmd: ['sleep', '1000'] });
  const psql = (sql: string, ...flags: string[]) => execute(kit, client, ['psql', '-h', 'db', '-U', 'postgres', ...flags, '-c', sql]);
  await listening(kit, db, 5432);
  const refused = await psql('select 1');
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /could not translate host name "db"/);
  const wget = await execute(kit, client, ['wget', '-qO-', 'http://db:5432']);
  assert.deepEqual(wget, { stdout: '', stderr: "wget: bad address 'db:5432'\n", code: 1 });
  await docker.networks.connect('private', client);
  assert.equal((await psql('create table items (id serial primary key, label text not null)')).stdout, 'CREATE TABLE\n');
  assert.equal((await psql("insert into items (label) values ('it''s ok')")).stdout, 'INSERT 0 1\n');
  const query = 'select id, label from items';
  const expected = " id |  label  \n----+---------\n  1 | it's ok\n(1 row)\n\n";
  assert.deepEqual(await psql(query), { stdout: expected, stderr: '', code: 0 });
  await docker.containers.restart(db);
  await listening(kit, db, 5432);
  assert.deepEqual(await psql(query), { stdout: expected, stderr: '', code: 0 });

  const rows = async (sql: string, stdout: string) => assert.deepEqual(await psql(sql, '-At'), { stdout, stderr: '', code: 0 });
  await rows("insert into items (label) values ('second') returning *", '2|second\n');
  await rows('select count(*) from items', '2\n');
  await rows('delete from items where id = 1 returning id, label', "1|it's ok\n");
  await rows(query, '2|second\n');
  await rows('delete from items returning label', 'second\n');
  await rows('select count(*) from items', '0\n');
});

test('Redis distributes queued work once per item and broadcasts to all three Compose replicas', async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['redis:alpine'] });
  const { cauldron: { projects }, machine } = kit;
  const place = await project(kit, encode(`services:
  queue:
    image: redis:alpine
  client:
    image: redis:alpine
    command: sleep 1000
`));
  const events = await Array.fromAsync(await projects.up(place, { detach: true, scale: { client: 3 } }));
  const end = events.at(-1);
  assert.ok(end?.type === 'end' && end.code === 0);
  const services = await projects.ps(place);
  const queue = services.find(({ service }) => service === 'queue')!;
  await listening(kit, queue.id, 6379);
  const replicas = services.filter(({ service }) => service === 'client');
  assert.equal(replicas.length, 3);
  const clients = await Promise.all(replicas.map(async ({ id }) => new RedisClient(await machine.kernel.container(id).main!.connect('queue', 6379))));
  const send = async (...args: string[]) => (await execute(kit, queue.id, ['redis-cli', ...args])).stdout;
  const waiting = Promise.all(clients.map((client) => client.send('BLPOP', 'jobs', 60)));
  assert.equal(await send('RPUSH', 'jobs', 'a', 'b', 'c'), '3\n');
  assert.deepEqual((await waiting).sort(), [['jobs', 'a'], ['jobs', 'b'], ['jobs', 'c']]);
  assert.equal(await send('LLEN', 'jobs'), '0\n');
  for (const client of clients) assert.deepEqual(await client.send('SUBSCRIBE', 'events'), ['subscribe', 'events', 1]);
  assert.equal(await send('PUBLISH', 'events', 'done'), '3\n');
  for (const client of clients) {
    assert.deepEqual(await client.next(), ['message', 'events', 'done']);
    client.close();
  }
});

test('Redis reloads the last increment from disk after a restart', async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['redis:alpine'] });
  const id = await run(kit, 'store', 'redis:alpine');
  const value = async (cmd: string) => (await execute(kit, id, ['redis-cli', cmd, 'total'])).stdout;
  await listening(kit, id, 6379);
  assert.equal(await value('INCR'), '1\n');
  assert.equal(await value('INCR'), '2\n');
  await kit.docker.containers.restart(id);
  await listening(kit, id, 6379);
  assert.match(await logs(kit, id), /DB saved on disk[\s\S]*keys loaded: 1/);
  assert.equal(await value('GET'), '2\n');
});

test('the stand-in reports unsupported scripts without reading the source and watches for edits', async (t) => {
  const kit = await startKit(t, { speed: 10, images: ['python:alpine', 'node:24-alpine'] });
  const scripts = { volume: 'scripts' };
  const HostConfig = { Binds: ['scripts:/work:ro'] };
  const python = await run(kit, 'python', 'python:alpine', { Cmd: ['sleep', '1000'], HostConfig });
  const node = await run(kit, 'node', 'node:24-alpine', { Cmd: ['node', '--watch', '/work/test.js'], HostConfig });
  await until(async () => (await logs(kit, node)).includes('MODULE_NOT_FOUND'));
  const reads = [python, node].map((id) => t.mock.method(kit.machine.kernel.container(id).files, 'read'));
  await kit.cauldron.files.write(scripts, '/test.py', encode('42'));
  const result = await execute(kit, python, ['python', '/work/test.py']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /cannot run \/work\/test\.py\./);
  for (const [index, source] of ['42', '43'].entries()) {
    await kit.cauldron.files.write(scripts, '/test.js', encode(source));
    await until(async () => (await logs(kit, node)).match(/cannot run \/work\/test\.js\./g)?.length === index + 1);
  }
  assert.match(await logs(kit, node), /Restarting '\/work\/test\.js'/);
  const sources = reads.flatMap((read) => read.mock.calls.map(({ arguments: [path] }) => path));
  assert.deepEqual(sources.filter((path) => path.startsWith('/work/')), []);
});
