// What the client sends and understands. Whether wci answers like this is tested in `core/`.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, CauldronClient, jsonResponse, problemsIn, streamOf, type ApiRequest, type ApiResponse, type ProjectEvent, type ProjectFiles } from '../src/index.ts';

const counter: ProjectFiles = { volume: 'counter', folder: '/' };

/** A client that gets the same answer to everything, and what it has asked for. */
function clientWith(answer: () => ApiResponse) {
  const requests: ApiRequest[] = [];
  const client = new CauldronClient({
    async request(request) {
      requests.push(request);
      return answer();
    },
  });
  const sent = () => requests.map(({ method, path, body }) => ({ method, path, body: body === undefined ? undefined : JSON.parse(body) }));
  return { projects: client.projects, sent };
}

const lines = (...values: object[]): ApiResponse => ({ status: 200, headers: {}, body: streamOf(new TextEncoder().encode(values.map((value) => `${JSON.stringify(value)}\n`).join(''))) });

test('a command is a request with its name, and its flags are in the body', async () => {
  const events: ProjectEvent[] = [
    { time: 1, type: 'operation', id: 'a1', command: 'up', project: 'counter' },
    { time: 2, type: 'progress', id: 'Container counter-web-1', kind: 'container', name: 'counter-web-1', service: 'web', status: 'working', text: 'Creating' },
    { time: 3, type: 'end', code: 0 },
  ];
  const { projects, sent } = clientWith(() => lines(...events));
  const received: ProjectEvent[] = [];
  for await (const event of await projects.up(counter, { detach: true, services: ['web'], signal: new AbortController().signal })) received.push(event);
  assert.deepEqual(received, events);
  assert.deepEqual(sent(), [{ method: 'POST', path: '/cauldron/v1/projects/up', body: { project: counter, detach: true, services: ['web'] } }]);
});

test('the signal for a container is not the one that stops the request', async () => {
  const { projects, sent } = clientWith(() => lines());
  await projects.kill({ name: 'counter' }, { killSignal: 'SIGHUP', signal: new AbortController().signal });
  assert.deepEqual(sent()[0]?.body, { project: { name: 'counter' }, signal: 'SIGHUP' });
});

test('an operation can be followed, answered and interrupted by others', async () => {
  const { projects, sent } = clientWith(() => lines());
  await projects.follow('a1', { tail: 10 });
  await projects.answer('a1', 1, true);
  await projects.interrupt('a1');
  assert.deepEqual(sent(), [
    { method: 'GET', path: '/cauldron/v1/projects/operations/a1?tail=10', body: undefined },
    { method: 'POST', path: '/cauldron/v1/projects/operations/a1/answer', body: { question: 1, yes: true } },
    { method: 'POST', path: '/cauldron/v1/projects/operations/a1/interrupt', body: undefined },
  ]);
});

test('a request that fails because of the files says where the problem is', async () => {
  const problem = { severity: 'error', message: 'services.web.ports must be a array', field: 'services.web.ports', range: { file: '/compose.yaml', line: 4, column: 12, endLine: 4, endColumn: 16 } };
  const { projects } = clientWith(() => jsonResponse(400, { message: problem.message, problems: [problem] }));
  const error = await projects.up(counter).catch((error: unknown) => error);
  assert(error instanceof ApiError);
  assert.equal(error.message, problem.message);
  assert.deepEqual(problemsIn(error), [problem]);
  assert.deepEqual(problemsIn(new Error('something else')), []);
});
