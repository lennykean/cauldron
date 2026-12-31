import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, type CauldronClient, type ProgressEvent, type ProjectEvent, type ProjectOperation, type ProjectSummary } from '@cauldron/api-client';
import { activityOf, after, begin, hasFailed, onlyWatches, Operations, picture, reasonOf, titleOf, type Operation } from './operations.ts';
import { needsRegistryRoute } from './making.ts';
import { until } from '../simulation/test-kit.ts';

const step = (kind: ProgressEvent['kind'], name: string, text: string, more: Partial<ProgressEvent> = {}): ProjectEvent => ({
  time: 0,
  type: 'progress',
  id: `${kind[0]!.toUpperCase()}${kind.slice(1)} ${name}`,
  kind,
  name,
  status: /ing$/.test(text) && text !== 'Running' ? 'working' : 'done',
  text,
  ...more,
});
const container = (service: string, text: string, more: Partial<ProgressEvent> = {}) => step('container', `notes-${service}-1`, text, { service, ...more });
const layer = (image: string, id: string, text: string, current?: number, total?: number): ProjectEvent => ({ ...(step('layer', id, text) as ProgressEvent & { time: number }), id, parent: `Image ${image}`, current, total });
const run = (events: ProjectEvent[], command = 'up'): Operation => events.reduce((operation, event) => after(operation, event), begin('', command, 'notes', 0));
const first: ProjectEvent = { time: 0, type: 'operation', id: '7', command: 'up', project: 'notes' };

test('says what it is busy with, from the pulls to the last container', () => {
  const events: ProjectEvent[] = [first];
  const activity = (...more: ProjectEvent[]) => activityOf(run((events.push(...more), events))).text;
  assert.equal(activity(), '');
  assert.equal(activity(step('image', 'nginx:alpine', 'Pulling')), 'Pulling nginx:alpine');
  assert.equal(activity(step('image', 'postgres:17-alpine', 'Pulling')), 'Pulling 2 images');
  assert.equal(activity(step('image', 'nginx:alpine', 'Pulled')), 'Pulling postgres:17-alpine');
  assert.equal(activity(step('image', 'postgres:17-alpine', 'Pulled')), '');
  assert.equal(activity(step('network', 'notes_back', 'Creating')), 'Creating network notes_back');
  assert.equal(activity(step('network', 'notes_back', 'Created'), container('db', 'Creating'), container('app', 'Creating')), 'Creating db and app');
  assert.equal(activity(container('proxy', 'Creating')), 'Creating 3 containers');
  assert.equal(activity(container('db', 'Created'), container('app', 'Created'), container('proxy', 'Created'), container('db', 'Starting')), 'Starting db');
  assert.equal(activity(container('db', 'Started'), container('db', 'Waiting')), 'Waiting for db');
  assert.equal(activity(container('proxy', 'Starting')), 'Starting proxy');
  const question = { time: 0, type: 'question', question: 1, text: 'Recreate?', default: false } as const;
  assert.equal(activity(container('proxy', 'Started'), question), 'Waiting for an answer: Recreate?');
  assert.equal(activity(container('proxy', 'Starting'), question, { time: 0, type: 'answer', question: 1, yes: true }), 'Starting proxy');
  assert.equal(activity(container('proxy', 'Started'), container('db', 'Healthy'), container('app', 'Starting')), 'Starting app');
  assert.equal(titleOf(run(events)), 'Starting notes');
  assert.equal(run(events).id, '7');
});

test('a build says which step is at work, since when, and what it prints', () => {
  const build = (service: string, name: string, started: number, output?: string): ProjectEvent => ({ time: 0, type: 'build', service, now: { name, started, output } });
  const events = [step('image', 'todo-backend', 'Building', { service: 'backend' }), step('image', 'todo-client', 'Building', { service: 'client' }), build('backend', '[backend 3/5] RUN npm ci', 200, 'added 214 packages')];
  assert.deepEqual(activityOf(run(events)), { text: 'backend: RUN npm ci', since: 200, output: 'added 214 packages' });
  events.push(build('client', '[client 2/4] COPY . .', 100));
  assert.deepEqual(activityOf(run(events)), { text: 'client: COPY . .', since: 100, output: 'and 1 more image' });
  events.push(step('image', 'todo-client', 'Built', { service: 'client' }));
  assert.equal(activityOf(run(events)).text, 'backend: RUN npm ci');
  events.push(step('image', 'todo-backend', 'Built', { service: 'backend' }));
  assert.equal(activityOf(run(events)).text, '');
});

test('layers belong to their image, and one that two images share counts once', () => {
  const operation = run([
    step('image', 'nginx:alpine', 'Pulling'),
    step('image', 'redis:alpine', 'Pulling'),
    layer('nginx:alpine', 'aaa', 'Pulling fs layer'),
    layer('nginx:alpine', 'bbb', 'Pulling fs layer'),
    layer('redis:alpine', 'aaa', 'Pulling fs layer'),
    layer('nginx:alpine', 'config', 'Download complete'),
    layer('nginx:alpine', 'aaa', 'Downloading', 50, 100),
    layer('redis:alpine', 'aaa', 'Downloading', 50, 100),
    layer('nginx:alpine', 'bbb', 'Downloading', 300, 300),
    layer('nginx:alpine', 'bbb', 'Pull complete'),
  ]);
  assert.deepEqual(operation.images.map(({ name, layers }) => [name, layers.map(({ id, state, size }) => [id, state, size])]), [
    ['nginx:alpine', [['aaa', 'downloading', 100], ['bbb', 'done', 300]]],
    ['redis:alpine', [['aaa', 'downloading', 100]]],
  ]);
  const { received, total } = picture(operation.images);
  assert.deepEqual([received, total], [350, 400]);
  assert.deepEqual(operation.steps, []);
  const later = after(operation, layer('nginx:alpine', 'ccc', 'Pulling fs layer'));
  assert.equal(later.pulled, operation.pulled);
});

test('a failure has the words of the engine, and Ctrl+C is none', () => {
  const error = 'Error response from daemon: driver failed programming external connectivity on endpoint notes-proxy-1: Bind for 0.0.0.0:8081 failed: port is already allocated';
  const failed = run([first, container('proxy', 'Error', { status: 'error' }), { time: 0, type: 'end', code: 1, error }]);
  assert.ok(hasFailed(failed));
  assert.equal(titleOf(failed), 'Could not start notes');
  assert.match(reasonOf(failed), /^driver failed .* port is already allocated$/);
  assert.equal(reasonOf(run([{ time: 0, type: 'end', code: 3 }])), 'The command ended with code 3');
  for (const code of [0, 130]) assert.equal(hasFailed(run([{ time: 0, type: 'end', code }])), false);
  assert.equal(hasFailed({ ...failed, stopping: true }), false);
  assert.equal(titleOf(run([], 'down')), 'Removing notes');
});

test('up with output is no news any more when everything runs', () => {
  const events: ProjectEvent[] = [container('db', 'Created'), container('app', 'Created'), { time: 0, type: 'attach', names: ['db-1', 'app-1'] }];
  assert.equal(onlyWatches(run(events)), false);
  events.push(container('db', 'Started'), container('app', 'Starting'));
  assert.equal(onlyWatches(run(events)), false);
  events.push(container('app', 'Started'));
  assert.equal(onlyWatches(run(events)), true);
  // Without output, the command ends by itself.
  assert.equal(onlyWatches(run([container('db', 'Started')])), false);
});

test('watch begins like up, and is no news any more when it looks for changes', () => {
  const says = (text: string): ProjectEvent => ({ time: 0, type: 'log', name: '#watch', service: '', container: '', stream: 'stdout', text });
  const events: ProjectEvent[] = [{ ...first, command: 'watch' }, step('image', 'todo-client', 'Building', { service: 'client' })];
  assert.equal(titleOf(run(events, 'watch')), 'Starting notes');
  assert.equal(onlyWatches(run(events, 'watch')), false);
  events.push(container('client', 'Started'), says('Watch enabled'));
  assert.equal(onlyWatches(run(events, 'watch')), true);
  assert.equal(onlyWatches(run([says('Syncing service "client" after 1 changes were detected')], 'watch')), false);
});

const streamOf = (events: ProjectEvent[]) =>
  new ReadableStream<ProjectEvent>({
    start(controller) {
      for (const event of events) controller.enqueue(event);
      controller.close();
    },
  });

/** Answers like wci. `events` belong to the operation 7. */
function engine(list: Partial<ProjectOperation>[], events: ProjectEvent[], ended: Partial<ProjectOperation>[] = []) {
  const calls: string[] = [];
  const full = (operation: Partial<ProjectOperation>): ProjectOperation => ({ id: '7', command: 'up', project: 'notes', started: 0, ended: null, code: null, error: null, ...operation });
  const projects = {
    followList: async () =>
      new ReadableStream<ProjectSummary[]>({
        start: (controller) => controller.enqueue([{ name: 'notes', status: '', files: { volume: 'notes', folder: '/' }, containers: [], operations: list.map(full) }]),
      }),
    operations: async () => ended.map(full),
    follow: async (id: string) => (calls.push(`follow ${id}`), streamOf(events)),
    up: async () => (calls.push('up'), streamOf(events)),
    interrupt: async (id: string) => void calls.push(`interrupt ${id}`),
  };
  return { cauldron: { projects } as unknown as CauldronClient, calls };
}

const soon = () => new Promise((resolve) => setTimeout(resolve, 100));

test('follows what others do, shows failures, and starts it again', async (t) => {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const { cauldron, calls } = engine([{}], [first, container('db', 'Starting'), { time: 0, type: 'end', code: 1, error: 'No space left' }]);
  const operations = new Operations(cauldron, stopped.signal);
  // On a busy PC, this takes longer than a moment.
  await until(() => operations.shown.get().some(hasFailed));
  assert.deepEqual(calls, ['follow 7']);
  const [failed] = operations.shown.get();
  assert.deepEqual([titleOf(failed!), reasonOf(failed!)], ['Could not start notes', 'No space left']);
  operations.again(failed!)!();
  await until(() => calls.length > 1);
  await soon();
  assert.deepEqual(calls, ['follow 7', 'up']);
  operations.forget(operations.shown.get()[0]!);
  await soon();
  assert.deepEqual(operations.shown.get(), []);
});

test('shows what this view starts from the first moment, and an error before the operation begins', async (t) => {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const { cauldron, calls } = engine([], []);
  const operations = new Operations(cauldron, stopped.signal);
  const events = Promise.withResolvers<ReadableStream<ProjectEvent>>();
  const ended = operations.start('notes', 'up', () => events.promise);
  await soon();
  assert.equal(titleOf(operations.shown.get()[0]!), 'Starting notes');
  events.reject(new ApiError(400, 'services.web.ports[0] is wrong'));
  assert.equal(reasonOf(await ended), 'services.web.ports[0] is wrong');
  await soon();
  assert.ok(hasFailed(operations.shown.get()[0]!));

  const done = await operations.start('notes', 'up', async () => streamOf([first, container('db', 'Started'), { time: 0, type: 'end', code: 0 }]));
  assert.equal(done.id, '7');
  await soon();
  assert.deepEqual(operations.shown.get(), []);
  await operations.interrupt(done);
  assert.deepEqual(calls, ['interrupt 7']);
});

test('says it once when the connection breaks, even if the project got another name', async (t) => {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const { cauldron } = engine([], []);
  const operations = new Operations(cauldron, stopped.signal);
  const stream = new TransformStream<ProjectEvent, ProjectEvent>();
  const writer = stream.writable.getWriter();
  const ended = operations.start('notes', 'up', async () => stream.readable);
  await writer.write({ ...first, project: 'notes-2' } as ProjectEvent);
  await writer.write(container('db', 'Starting'));
  await writer.abort(new Error('The engine has stopped')).catch(() => {});
  assert.equal(reasonOf(await ended), 'The engine has stopped');
  await soon();
  assert.deepEqual(operations.shown.get().map(titleOf), ['Could not start notes-2']);
});

test('finds the last failure when a view opens later', async (t) => {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const now = Date.now();
  const { cauldron } = engine([], [], [
    { id: '1', project: 'notes', ended: now, code: 1, error: 'Port taken' },
    { id: '2', project: 'notes', ended: now, code: 0 },
    { id: '3', project: 'moon', ended: now, code: 1, error: 'No such image' },
    { id: '4', project: 'counter', ended: now - 3_600_000, code: 1, error: 'Long ago' },
  ]);
  const operations = new Operations(cauldron, stopped.signal);
  await soon();
  assert.deepEqual(operations.shown.get().map((operation) => [operation.project, reasonOf(operation)]), [['moon', 'No such image']]);
});

test('a recent pull failure can offer offline recovery even without files for retry', async (t) => {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const error = 'web: This site can’t download images by itself. Turn on the bridge or use the Cauldron extension.';
  const { cauldron } = engine([], [], [{ project: 'moon', ended: Date.now(), code: 1, error }]);
  const operations = new Operations(cauldron, stopped.signal);
  await until(() => operations.shown.get().some(hasFailed));
  const failed = operations.shown.get()[0]!;
  assert.equal(operations.again(failed), undefined);
  assert.ok(needsRegistryRoute(reasonOf(failed)));
});

test('a build that has failed says which command it was, and what helps', () => {
  const step = { name: '[backend 3/5] RUN npm ci', started: 0 };
  const failed = (error: object) => reasonOf(run([first, { time: 0, type: 'build', service: 'backend', now: step }, { time: 1, type: 'build', service: 'backend', error } as ProjectEvent, { time: 2, type: 'end', code: 1, error: 'ten lines of the Dockerfile' }]));
  const message = 'process "/bin/sh -c npm ci" did not complete successfully: exit code: 1';
  assert.equal(failed({ message, exit_code: 1 }), 'backend: RUN npm ci ended with code 1');
  const help = `${message}\nThis step could not reach nodejs.org.\nTurn on cauldron-bridge to allow it.`;
  assert.equal(failed({ message: help, exit_code: 1, file: 'Dockerfile', first_line: 62 }), 'backend: RUN npm ci ended with code 1 (Dockerfile, line 62). This step could not reach nodejs.org. Turn on cauldron-bridge to allow it.');
  assert.equal(failed({ message: 'unknown instruction: RNU', file: 'Dockerfile', first_line: 4 }), 'backend: unknown instruction: RNU (Dockerfile, line 4)');
});
