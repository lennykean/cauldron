// What the client sends and understands. Whether wci answers like this is tested in `core/`.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, openedIn, streamOf, type ApiRequest, type Environment, type EnvironmentEvent } from '../src/index.ts';

const shop = { name: 'shop', container: '3f1c9e', folder: '/workspaces/shop' } as Environment;

const started: EnvironmentEvent[] = [
  { time: 1, type: 'operation', id: 'a1', command: 'open', project: 'shop' },
  { time: 2, type: 'step', step: 'containers', status: 'working', text: 'Starting shop' },
];

/** A client that gets these events as the answer to everything, and what it has asked for. */
function clientWith(events: EnvironmentEvent[]) {
  const requests: Pick<ApiRequest, 'method' | 'path'>[] = [];
  const bodies: unknown[] = [];
  const { environments } = new CauldronClient({
    async request({ method, path, body }) {
      requests.push({ method, path });
      if (body !== undefined) bodies.push(JSON.parse(body));
      return { status: 200, headers: {}, body: streamOf(new TextEncoder().encode(events.map((event) => `${JSON.stringify(event)}\n`).join(''))) };
    },
  });
  return { environments, requests, bodies };
}

test('every change is a request with its name', async () => {
  const { environments, requests, bodies } = clientWith([]);
  const signal = new AbortController().signal;
  await environments.create({ from: { git: 'https://github.com/acme/shop' }, signal });
  await environments.open('shop', { signal });
  await environments.stop('shop');
  await environments.rebuild('shop', { noCache: true, signal });
  await environments.rm('shop', { volumes: true });
  await environments.rename('shop', 'tea');
  assert.deepEqual(
    requests,
    ['create', 'open', 'stop', 'rebuild', 'rm', 'rename'].map((command) => ({ method: 'POST', path: `/cauldron/v1/environments/${command}` })),
  );
  assert.deepEqual(bodies, [{ from: { git: 'https://github.com/acme/shop' } }, { name: 'shop' }, { name: 'shop' }, { name: 'shop', noCache: true }, { name: 'shop', volumes: true }, { name: 'shop', to: 'tea' }]);
});

test('operations are those of environments', async () => {
  const { environments, requests } = clientWith([]);
  await environments.follow('a1');
  await environments.interrupt('a1');
  assert.deepEqual(requests, [
    { method: 'GET', path: '/cauldron/v1/environments/operations/a1' },
    { method: 'POST', path: '/cauldron/v1/environments/operations/a1/interrupt' },
  ]);
});

test('an environment is open as soon as somebody can work in it', async () => {
  const opened: EnvironmentEvent = { time: 3, type: 'environment', environment: shop };
  const later: EnvironmentEvent = { time: 4, type: 'step', step: 'commands', status: 'working', text: 'npm install' };
  const { environments } = clientWith([...started, opened, later]);
  const shown: EnvironmentEvent[] = [];
  assert.deepEqual(await openedIn(await environments.open('shop'), (event) => shown.push(event)), shop);
  assert.deepEqual(shown, [...started, opened]);
});

test('an environment that cannot be opened says why', async () => {
  const failed = clientWith([...started, { time: 3, type: 'end', code: 1, error: 'There is no image node:42.' }]);
  await assert.rejects(openedIn(await failed.environments.open('shop')), { message: 'There is no image node:42.' });
  const stopped = clientWith([...started, { time: 3, type: 'end', code: 130 }]);
  await assert.rejects(openedIn(await stopped.environments.open('shop')), /Somebody has stopped this/);
});

test('a folder goes there in three steps, which look like one', async () => {
  const requests: string[] = [];
  let sent = 0;
  const line = (event: object) => new TextEncoder().encode(`${JSON.stringify(event)}\n`);
  const answers: Record<string, object[]> = {
    '/environments/create': [{ type: 'operation', id: 'a1', command: 'create', project: 'shop-2' }, { type: 'end', code: 0 }],
    '/environments/open': [{ type: 'operation', id: 'a2', command: 'open', project: 'shop-2' }, { type: 'end', code: 0 }],
  };
  const { environments } = new CauldronClient({
    async request({ method, path, body, upgrade }) {
      const short = path.replace('/cauldron/v1', '');
      requests.push([method, short, body].filter(Boolean).join(' '));
      const input = upgrade && new WritableStream<Uint8Array>({ write: (piece) => void (sent += piece.length) });
      return { status: 200, headers: {}, body: streamOf(...(answers[short] ?? []).map(line)), ...(input && { input }) };
    },
  });
  const events: string[] = [];
  const stream = await environments.create({ from: { folder: 'shop', size: 3 }, runsOnly: true, archive: streamOf(new Uint8Array(3)) });
  for await (const event of stream) events.push(event.type === 'step' ? `${event.step} ${event.status}` : event.type);
  assert.deepEqual(requests, ['POST /environments/create {"from":{"folder":"shop","size":3},"runsOnly":true}', 'POST /files/archive?volume=shop-2&path=%2F', 'POST /environments/open {"name":"shop-2"}']);
  assert.equal(sent, 3);
  assert.deepEqual(events, ['operation', 'files working', 'files working', 'files done', 'operation', 'end']);
});
