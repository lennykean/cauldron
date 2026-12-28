import type { ContainerSummary } from '@cauldron/api-client';
import { answersOf, losesSomething, type Clients, type Unsaved, type WorkPlace } from '@cauldron/shared';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beforeEnding, editorsOf, otherStop, projectStop } from './ending.ts';
import { childrenOf, entriesOf } from './entries.ts';
import type { Project } from './items.ts';

const container = (Id: string, name: string, Labels: Record<string, string> = {}) => ({ Id, Names: [`/${name}`], Labels }) as ContainerSummary;
const dev = container('dev', 'shop-dev', { 'cauldron.environment': 'shop' });
const api = container('a', 'shop-api-1');
const db = container('b', 'shop-db-1');
const clean: Unsaved = { windows: 1, silent: 0, files: [] };
const dirty: Unsaved = { ...clean, files: ['/draft.ts'] };

test('a clean project editor cannot hide a dirty service editor', async () => {
  const calls: [WorkPlace, boolean][] = [];
  const editors = editorsOf([dev, api], async (place, save) => {
    calls.push([place, save]);
    return place.isEnvironment || save ? clean : dirty;
  });
  const unsaved = await editors(false);
  assert.deepEqual(unsaved, { windows: 2, silent: 0, files: dirty.files });
  const ending = { name: 'shop', act: 'stop' as const, inside: [], unsaved };
  assert.ok(losesSomething(ending));
  assert.deepEqual(answersOf(ending).map(({ text }) => text), ['Save and Stop', 'Stop Without Saving']);
  assert.deepEqual(await editors(true), { windows: 2, silent: 0, files: [] });
  const project = { name: 'shop', isEnvironment: true };
  const service = { name: 'shop-api-1', isEnvironment: false, container: 'a' };
  assert.deepEqual(calls, [[project, false], [service, false], [project, true], [service, true]]);
});

test('a Compose project checks each service once and waits for the last save', async () => {
  const pending = Promise.withResolvers<Unsaved>();
  const calls: string[] = [];
  const editors = editorsOf([api, db, { ...api }], async ({ container }, save) => {
    calls.push(container!);
    if (!save) return dirty;
    return container === 'a' ? clean : pending.promise;
  });
  assert.deepEqual(await editors(false), { windows: 2, silent: 0, files: ['/draft.ts', '/draft.ts'] });
  let done = false;
  const saving = editors(true).then((left) => {
    done = true;
    return left;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  pending.resolve(dirty);
  assert.deepEqual(await saving, { ...dirty, windows: 2 });
  assert.deepEqual(calls, ['a', 'b', 'a', 'b']);
});

test('project identity survives replacement and differs from a service ID or name', async () => {
  const calls: WorkPlace[] = [];
  const editors = editorsOf([dev, { ...dev, Id: 'new' }, container('shop', 'shop'), container('term', 'shell', { 'cauldron.terminal': '' })], async (place) => {
    calls.push(place);
    return clean;
  });
  await editors(false);
  assert.deepEqual(calls, [{ name: 'shop', isEnvironment: true }, { name: 'shop', isEnvironment: false, container: 'shop' }]);
});

test('a missing reply or rejected request cannot confirm a clean project', async () => {
  for (const save of [false, true]) {
    const missing = editorsOf([dev, api], async ({ isEnvironment }) => isEnvironment ? clean : undefined);
    assert.equal(await missing(save), undefined);
    const failed = editorsOf([dev, api], async ({ isEnvironment }) => {
      if (!isEnvironment) throw new Error('Editor unavailable');
      return clean;
    });
    await assert.rejects(failed(save), /Editor unavailable/);
  }
});

test('a silent service window remains visible after the other editors save', async () => {
  const editors = editorsOf([api, db], async ({ container }) => container === 'a' ? clean : { windows: 2, silent: 1, files: [] });
  assert.deepEqual(await editors(true), { windows: 3, silent: 1, files: [] });
});

function clientsWith(containers: ContainerSummary[]): Clients {
  return {
    cauldron: { terminals: { list: async () => [] } },
    docker: { containers: { list: async () => containers, top: async () => ({ Titles: [], Processes: [] }) } },
  } as unknown as Clients;
}

function filteredGroup() {
  const containers = [api, db].map((one) => ({ ...one, State: 'running' as const, Image: 'app', Labels: { 'com.docker.compose.project': 'shop' } }));
  const project: Project = {
    name: 'parent',
    environment: undefined,
    items: containers.map((container) => ({ id: container.Id, name: container.Id, container, group: 'shop', project: 'parent' })),
  };
  const [entry] = entriesOf([project], [], 'api', () => true);
  assert.ok(entry?.project);
  const [row] = childrenOf(entry.project, entry.items).groups;
  assert.deepEqual(row!.items.map(({ id }) => id), ['a']);
  const clients = clientsWith(containers);
  const controller = new AbortController();
  const stops: string[] = [];
  const wish = projectStop(row!.group);
  const run = (saveDb: () => Promise<Unsaved>) => beforeEnding(clients, wish, async (place, save) => {
    if (place.container !== db.Id) return clean;
    return save ? saveDb() : dirty;
  }, () => stops.push(wish.name), controller.signal);
  return { containers, controller, stops, run };
}

test('a hidden database vetoes a filtered group Stop and Cancel vetoes a pending save', async () => {
  const { controller, stops, run } = filteredGroup();
  const pending = Promise.withResolvers<Unsaved>();
  const question = await run(() => pending.promise);
  assert.deepEqual(stops, []);
  assert.deepEqual(question?.ending.unsaved.files, dirty.files);
  const saving = question!.answer(true);
  controller.abort();
  pending.resolve(clean);
  await saving;
  assert.deepEqual(stops, []);
});

test('a failed hidden save allows a retry, and a successful retry stops the whole group once', async () => {
  const { stops, run } = filteredGroup();
  let saves = 0;
  const question = await run(async () => ++saves === 1 ? dirty : clean);
  const retry = await question!.answer(true);
  assert.equal(retry?.problem, 'Save failed.');
  assert.deepEqual(retry?.ending.unsaved.files, ['/draft.ts']);
  assert.deepEqual(stops, []);
  await retry!.answer(true);
  assert.deepEqual(stops, ['shop']);
});

test('an old confirmation cannot stop a replacement or a newly started service', async () => {
  for (const save of [false, true]) {
    const { containers, stops, run } = filteredGroup();
    const question = await run(async () => clean);
    const added = { ...containers[0]!, Id: 'new' };
    if (save) containers.push(added);
    else containers[0] = added;
    await assert.rejects(question!.answer(save), /Containers changed/);
    assert.deepEqual(stops, []);
  }
});

const holder: ContainerSummary = {
  ...api, State: 'running', Labels: { 'cauldron.project': 'shop' },
  Ports: [{ IP: '0.0.0.0', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }],
};

test('Access and port actions require a unique running owner', () => {
  const name = 'shop-api-1';
  assert.equal(otherStop([holder], name, { project: 'blog' }), undefined);
  assert.equal(otherStop([holder], name, { port: '8081' }), undefined);
  assert.equal(otherStop([holder], 'other', { port: '8080' }), undefined);
  assert.equal(otherStop([{ ...holder, State: 'exited' }], name, { project: 'shop' }), undefined);
  assert.equal(otherStop([holder, { ...holder, Id: 'new' }], name, { project: 'shop' }), undefined);
});

test('Access and port confirmations never transfer to a replacement with the same name', async () => {
  for (const owner of [{ project: 'shop' }, { port: '8080' }]) {
    const clients = clientsWith([{ ...holder, Id: 'replacement' }]);
    const wish = otherStop([holder], 'shop-api-1', owner)!;
    const stops: string[] = [];
    const question = await beforeEnding(clients, wish, async (place) => {
      assert.equal(place.container, holder.Id);
      return dirty;
    }, () => stops.push(wish.containers[0]!.Id), new AbortController().signal);
    await assert.rejects(question!.answer(false), /Containers changed/);
    assert.deepEqual(stops, []);
  }
});

function shopService(service: ContainerSummary, State: ContainerSummary['State']): ContainerSummary {
  return { ...service, State, Labels: { 'com.docker.compose.project': 'shop' } };
}

function stopShop(containers: ContainerSummary[]) {
  return projectStop({
    name: 'shop',
    environment: undefined,
    items: containers.map((container) => ({ id: container.Id, name: container.Id, project: 'shop', container })),
  });
}

for (const state of ['paused', 'restarting'] as const) {
  test(`a ${state} database contributes its program and editor to Stop`, async () => {
    const containers = [shopService(api, 'running'), shopService(db, state)];
    const clients = clientsWith(containers);
    clients.docker.containers.top = async (id) => ({
      Titles: ['PID', 'PPID', 'TTY', 'CMD'],
      Processes: id === db.Id ? [['1', '0', '?', 'postgres'], ['6', '1', 'pts/1', 'vim notes']] : [],
    });
    const stops: string[] = [];
    const ask = async (place: WorkPlace) => place.container === db.Id ? dirty : clean;
    const question = await beforeEnding(clients, stopShop(containers), ask, () => stops.push('shop'), new AbortController().signal);
    assert.deepEqual(stops, []);
    assert.deepEqual(question?.ending.inside.map(({ what }) => what), ['vim notes']);
    assert.deepEqual(question?.ending.unsaved.files, dirty.files);
    await question!.answer(false);
    assert.deepEqual(stops, ['shop']);
  });

  test(`a newly ${state} service invalidates an old Stop`, async () => {
    const containers = [shopService(api, 'running')];
    const stops: string[] = [];
    const question = await beforeEnding(clientsWith(containers), stopShop(containers), async () => dirty, () => stops.push('shop'), new AbortController().signal);
    containers.push(shopService(db, state));
    await assert.rejects(question!.answer(false), /Containers changed/);
    assert.deepEqual(stops, []);
  });
}

test('an extra API window cannot confirm a save for a missing database window', async () => {
  const containers = [shopService(api, 'running'), shopService(db, 'running')];
  const stops: string[] = [];
  const ask = async (place: WorkPlace, save: boolean) => {
    if (!save) return place.container === db.Id ? dirty : clean;
    return { ...clean, windows: place.container === db.Id ? 0 : 2 };
  };
  const question = await beforeEnding(clientsWith(containers), stopShop(containers), ask, () => stops.push('shop'), new AbortController().signal);
  const retry = await question!.answer(true);
  assert.deepEqual(stops, []);
  assert.equal(retry?.problem, 'Save not confirmed.');
  assert.equal((await retry!.answer(true))?.problem, 'Save not confirmed.');
  assert.deepEqual(stops, []);
});

test('a service whose only editor disappeared cannot confirm Save and Stop', async () => {
  const wish = otherStop([holder], 'shop-api-1', { project: 'shop' })!;
  const stops: string[] = [];
  const ask = async (_place: WorkPlace, save: boolean) => save ? { ...clean, windows: 0 } : dirty;
  const question = await beforeEnding(clientsWith([holder]), wish, ask, () => stops.push('shop'), new AbortController().signal);
  const retry = await question!.answer(true);
  assert.deepEqual(stops, []);
  assert.equal(retry?.problem, 'Save not confirmed.');
});
