// The logic that the panel and the editor share. It needs neither a browser nor Docker.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, ConnectionError, DockerClient, errorResponse, jsonResponse, type ApiRequest, type Connection, type ContainerSummary } from '@cauldron/api-client';
import { DockerStore, explain, nameOf, parsePorts, portText, portUrl, problems, splitCommand, stateOf } from '@cauldron/shared';
import { eventually } from '@cauldron/test-support/wait';

test('commands are split like in a shell', () => {
  assert.deepEqual(splitCommand(''), []);
  assert.deepEqual(splitCommand('  sleep   60 '), ['sleep', '60']);
  assert.deepEqual(splitCommand(`sh -c "while true; do echo 'a b'; done"`), ['sh', '-c', `while true; do echo 'a b'; done`]);
  assert.deepEqual(splitCommand(`echo '' a"b c"d 'x\\y' "say \\"hi\\" \\n" back\\ slash`), ['echo', '', 'ab cd', 'x\\y', 'say "hi" \\n', 'back slash']);
  assert.throws(() => splitCommand('echo "oops'), /a " that does not end/);
  assert.deepEqual(splitCommand('echo $HOME "${HOME}"'), ['echo', '$HOME', '${HOME}']);
  const values: Record<string, string> = { HOME: '/home/ada', TEXT: `two "words" $HOME`, NONE: '' };
  const split = (text: string) => splitCommand(text, (name) => values[name] ?? assert.fail(name));
  assert.deepEqual(split('$HOME/bin/x a${HOME}b "in $HOME"'), ['/home/ada/bin/x', 'a/home/adab', 'in /home/ada']);
  assert.deepEqual(split('$TEXT $NONE "$NONE"'), ['two "words" $HOME', '', '']);
  assert.deepEqual(split(`'$HOME' \\$HOME "\\$HOME" $ $1 "$(x)" \${HOME:-x}`), ['$HOME', '$HOME', '$HOME', '$', '$1', '$(x)', '${HOME:-x}']);
});

test('ports are written like for docker run -p', () => {
  assert.deepEqual(parsePorts(''), {});
  assert.deepEqual(parsePorts('8080:80, 5300:53/udp 443 127.0.0.1:9000:80'), {
    '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }, { HostIp: '127.0.0.1', HostPort: '9000' }],
    '53/udp': [{ HostIp: '127.0.0.1', HostPort: '5300' }],
    '443/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
  });
  for (const wrong of ['web', '80:', '1:2:3', '80/http']) assert.throws(() => parsePorts(wrong), /is not a port/, wrong);
});

test('containers are described in the words of Docker', () => {
  const container = (State: string, Status: string) => ({ State, Status }) as ContainerSummary;
  assert.equal(stateOf(container('running', 'Up 3 minutes')), 'running');
  assert.equal(stateOf(container('running', 'Up 3 minutes (healthy)')), 'running (healthy)');
  assert.equal(stateOf(container('running', 'Up 1 second (health: starting)')), 'running (health: starting)');
  assert.equal(stateOf(container('exited', 'Exited (137) 2 hours ago')), 'exited (137)');
  assert.equal(stateOf(container('created', 'Created')), 'created');
  assert.equal(nameOf({ Id: 'a'.repeat(64), Names: ['/web/db', '/db'] } as ContainerSummary), 'db');
  assert.equal(portText({ IP: '127.0.0.1', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }), '127.0.0.1:8080->80/tcp');
  assert.equal(portText({ IP: '::', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }), '[::]:8080->80/tcp');
  assert.equal(portText({ PrivatePort: 80, Type: 'tcp' }), '80/tcp');
  assert.equal(portUrl({ IP: '0.0.0.0', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }), 'http://localhost:8080/');
  assert.equal(portUrl({ IP: '127.0.0.1', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }), 'http://localhost:8080/');
  assert.equal(portUrl({ IP: '192.168.1.7', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }), 'http://192.168.1.7:8080/');
  assert.equal(portUrl({ IP: '127.0.0.1', PublicPort: 53, PrivatePort: 53, Type: 'udp' }), undefined);
});

/** A Docker with a list that the test can change, and events that the test can send. */
class FakeDocker implements Connection {
  containers: object[] = [];
  isRunning = true;
  canList = true;
  lists = 0;
  openStreams = 0;
  #events: ReadableStreamDefaultController<Uint8Array> | undefined;

  async request({ path, signal }: ApiRequest) {
    if (!this.isRunning) return errorResponse(502, 'Is the docker daemon running?');
    if (!path.includes('/events')) return this.lists++, this.canList ? jsonResponse(200, this.containers) : errorResponse(500, 'out of order');
    this.openStreams++;
    signal!.addEventListener('abort', () => this.openStreams--);
    return { status: 200, headers: {}, body: new ReadableStream<Uint8Array>({ start: (controller) => void (this.#events = controller) }) };
  }

  send(Action: string, ID = 'web', Type = 'container') {
    this.#events!.enqueue(new TextEncoder().encode(JSON.stringify({ Type, Action, Actor: { ID, Attributes: {} } }) + '\n'));
  }

  stop() {
    this.isRunning = false;
    this.#events!.error(new Error('gone'));
  }
}

test('people who use Cauldron never read about Docker or the proxy', () => {
  const late = new DOMException('Docker does not answer', 'TimeoutError');
  const refused = new ApiError(500, 'The disk is full');
  assert.deepEqual([late, refused].map((error) => explain(error, false)), [{ name: 'starting', detail: '' }, { name: 'noEngine', detail: 'The disk is full' }]);
  for (const name of ['starting', 'noEngine'] as const) assert.doesNotMatch(JSON.stringify(problems[name]), /docker|proxy/i);

  const names = [late, refused, new ConnectionError('Cannot connect'), new ApiError(401, ''), new ApiError(502, '')].map((error) => explain(error, true).name);
  assert.deepEqual(names, ['noAnswer', 'other', 'noProxy', 'oldToken', 'noDocker']);
});

test('the list becomes correct even if Docker sends the event too early', async (context) => {
  const fake = new FakeDocker();
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('the connection', () => store.getSnapshot().status === 'connected');

  fake.containers = [{ Id: 'web', Ports: [{ PrivatePort: 80 }] }];
  fake.send('start');
  await eventually('the container', () => store.getSnapshot().containers.length === 1);
  fake.containers = [{ Id: 'web', Ports: [{ PrivatePort: 80, PublicPort: 8080 }] }];
  await eventually('the port', () => store.getSnapshot().containers[0]!.Ports![0]!.PublicPort === 8080, 1000);
  assert.equal(store.getSnapshot().starts.get('web'), 1);
});

test('says that somebody has changed the options of a container', async (context) => {
  const fake = new FakeDocker();
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('the connection', () => store.getSnapshot().status === 'connected');
  fake.send('update');
  await eventually('the change', () => store.getSnapshot().updates.get('web') === 1);
  assert.equal(store.getSnapshot().starts.get('web'), undefined);
});

test('everything is new after the machine went back', async (context) => {
  const fake = new FakeDocker();
  fake.containers = [{ Id: 'web' }];
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('the list', () => store.getSnapshot().containers.length === 1);
  fake.containers = [{ Id: 'web' }, { Id: 'db' }];
  fake.send('reload', 'engine', 'daemon');
  await eventually('the starts', () => store.getSnapshot().starts.size === 2);
  assert.deepEqual(store.getSnapshot().containers.map(({ Id }) => Id), ['web', 'db']);
});

test('health checks do not cause a request for the list', async (context) => {
  const fake = new FakeDocker();
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('the connection', () => store.getSnapshot().status === 'connected');
  for (const action of ['exec_create: true', 'exec_start: true', 'exec_die']) fake.send(action);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fake.lists, 1);
  fake.send('health_status: healthy');
  await eventually('the new list', () => fake.lists > 1);
});

test('attempts to connect do not pile up', async (context) => {
  const fake = new FakeDocker();
  fake.canList = false;
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('a few attempts', () => fake.lists >= 3);
  assert.match(String(store.getSnapshot().error), /out of order/);
  assert.ok(fake.openStreams <= 1, `${fake.openStreams} streams are open`);
  fake.canList = true;
  await eventually('the connection', () => store.getSnapshot().status === 'connected');
});

test('without a connection there is no list, and it comes back on its own', async (context) => {
  const fake = new FakeDocker();
  fake.containers = [{ Id: 'web' }];
  const store = new DockerStore(new DockerClient(fake), ['container']);
  context.after(() => store.close());
  await eventually('the list', () => store.getSnapshot().containers.length === 1);
  fake.stop();
  await eventually('the error', () => store.getSnapshot().status === 'failed');
  assert.deepEqual(store.getSnapshot().containers, []);
  assert.match(String(store.getSnapshot().error), /Is the docker daemon running/);
  fake.isRunning = true;
  await eventually('the list', () => store.getSnapshot().status === 'connected' && store.getSnapshot().containers.length === 1);
});
