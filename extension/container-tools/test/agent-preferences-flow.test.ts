import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { ExecOptions, NewTerminal, Terminal } from '@cauldron/api-client';
import { createAgentPreferencesBridge } from '../../../editor/web/agent-preferences-bridge.ts';
import { AgentPreferencesStore, type AgentPreferencesBackend, type AgentPreferencesMutation, type VersionedAgentPreferences } from '../../../editor/web/agent-preferences.ts';
import { Agents } from '../agents/index.ts';
import type { Clients } from '../place.ts';

function agentFlow(t: TestContext, run: (container: string, cmd: string[]) => { code: number; text: string }) {
  let stored: VersionedAgentPreferences = { version: 0, preferences: { harnesses: {}, commands: [] } };
  const backend: AgentPreferencesBackend = {
    async read() { return structuredClone(stored); },
    async mutate(_folder, update) {
      stored = { version: stored.version + 1, preferences: update(structuredClone(stored.preferences)) };
      return structuredClone(stored);
    },
  };

  const requests: { container: string; cmd: string[]; code?: number }[] = [];
  const exec = {
    async create(container: string, { Cmd }: ExecOptions) {
      return { Id: String(requests.push({ container, cmd: Cmd })) };
    },
    async start(id: string) {
      const request = requests[Number(id) - 1]!;
      const { code, text } = run(request.container, request.cmd);
      request.code = code;
      return { output: [{ stream: 'stdout', data: new TextEncoder().encode(text) }] };
    },
    async inspect(id: string) { return { Running: false, ExitCode: requests[Number(id) - 1]!.code }; },
  };
  const records: Terminal[] = [];
  async function open(container = 'dev') {
    const place = { name: 'orchard', isEnvironment: true, folder: '/work', container, home: '/home/worker', containerName: 'dev', isOff: false };
    const store = new AgentPreferencesStore(place.name, {
      backend, notifier: { post() {}, subscribe: () => () => {} },
    });
    t.after(() => store.dispose());
    const bridge = createAgentPreferencesBridge(store);
    const loaded = bridge.read();
    let feed!: ReadableStreamDefaultController<Terminal[]>;
    const terminals = {
      follow: () => new ReadableStream<Terminal[]>({ start(controller) { feed = controller; } }),
      async label() {},
      async create({ container, exec, labels }: NewTerminal) {
        const created = records.length + 1;
        const id = String(created);
        records.push({
          id, created, container, command: exec.Cmd, labels: { ...labels }, state: 'created', status: [],
          pid: 0, exitCode: null, rows: 48, columns: 64, clients: 0, title: '',
        });
        feed.enqueue(structuredClone(records));
        return id;
      },
    };
    const clients = {
      gone: new AbortController().signal,
      cauldron: { terminals, access: { get: async () => ({ lines: [] }) } },
      docker: { exec, containers: { inspect: async () => ({ Name: '/dev', Config: { Labels: { 'cauldron.environment': place.name } } }) } },
    } as unknown as Clients;
    const agents = new Agents({
      place, clients: () => clients, open() {}, agentPreferences: store, loadPreferences: () => loaded,
      enter: async () => ({ container, shell: '/bin/ash', env: { PATH: '/usr/bin' }, user: 'worker', home: place.home }),
    });
    const name = (id: string) => agents.kinds.find(kind => kind.id === id)?.name;
    assert.equal(name('terminal'), 'Terminal');
    const snapshot = await loaded;
    assert.equal(snapshot.error, undefined);
    const listed = once(agents, 'change');
    feed.enqueue(structuredClone(records));
    await listed;
    assert.equal(name('terminal'), 'Terminal');

    async function save(mutation: AgentPreferencesMutation) {
      const changed = once(agents, 'change');
      const result = await bridge.update(mutation);
      assert.ok(result.ok, result.ok ? undefined : result.error);
      await changed;
      assert.equal(name('terminal'), 'Terminal');
      return result.savedCommandId;
    }
    const start = (id: string) => agents.start(id, undefined, () => {});
    const sessions = () => agents.sessions.map(({ session, label, state }) => ({ session, label, state }));
    return { save, name, start, sessions, preferences: snapshot.preferences };
  }
  return { open, records, requests };
}

test('a successful Settings read restores picker defaults after an unavailable first read', async t => {
  const backend: AgentPreferencesBackend = {
    async read() { throw new Error('Unavailable'); },
    async mutate() { throw new Error('Unexpected write'); },
  };
  const store = new AgentPreferencesStore('orchard', {
    backend, notifier: { post() {}, subscribe: () => () => {} },
  });
  t.after(() => store.dispose());
  const bridge = createAgentPreferencesBridge(store);
  const first = bridge.read();
  const warn = t.mock.method(console, 'warn', () => {});
  const agents = new Agents({
    place: { name: 'orchard', isEnvironment: true, folder: '/work', home: '/home/worker', containerName: 'dev', isOff: false },
    clients: () => ({ cauldron: { terminals: { follow: () => new ReadableStream() } } }) as unknown as Clients,
    open() {}, enter: async () => assert.fail('Unexpected launch'),
    agentPreferences: store, loadPreferences: () => first,
  });
  assert.equal((await first).error, 'Agent preferences unreadable.');
  assert.equal(warn.mock.callCount(), 1);
  const ids = () => agents.kinds.map(kind => kind.id);
  assert.deepEqual(ids(), ['terminal', 'custom']);

  backend.read = async () => undefined;
  let changes = 0;
  agents.addEventListener('change', () => changes++);
  const loaded = await bridge.read();
  assert.equal(loaded.error, undefined);
  assert.deepEqual(ids(), ['terminal', ...loaded.adapters.filter(adapter => adapter.defaultEnabled).map(adapter => adapter.id), 'custom']);
  await bridge.read();
  assert.equal(changes, 1);
});

test('saved agent edits reach the next launch and leave existing sessions intact across reloads', { timeout: 3000 }, async t => {
  // Only the explicit launch should request a lookup, an install and a second lookup.
  let call = 0;
  const { open, records, requests } = agentFlow(t, () => {
    call++;
    return { code: call === 1 ? 44 : 0, text: call === 1 ? 'missing' : call === 3 ? '/usr/bin/fruit' : '' };
  });
  const panel = await open();
  const id = await panel.save({ kind: 'addCommand', name: 'Seed', command: 'seed' });
  assert.ok(id);
  const kind = 'saved:' + id;
  assert.equal(panel.name(kind), 'Seed');
  const fields = {
    name: 'Fruit', command: 'fruit --mode', arguments: '"green pear" "" "$HOME"',
    installCommand: 'manager add', installArguments: '"fruit package" --local',
  };
  await panel.save({ kind: 'updateCommand', id, ...fields });
  assert.equal(panel.name(kind), 'Fruit');
  assert.equal(requests.length, 0);
  assert.equal(records.length, 0);

  await panel.start(kind);
  const executions = requests.map(request => request.cmd);
  assert.equal(executions.length, 3);
  assert.equal(executions[0]![4], '/usr/bin/fruit');
  assert.deepEqual(executions[1], ['manager', 'add', 'fruit package', '--local']);
  assert.deepEqual(executions[2], executions[0]);
  assert.deepEqual(records[0]!.command, ['/usr/bin/fruit', '--mode', 'green pear', '', '$HOME']);
  const original = panel.sessions();
  assert.ok(original[0]?.session);
  assert.equal(original[0]!.label, 'Fruit');

  await panel.save({ kind: 'updateCommand', id, name: 'Pear' });
  assert.equal(panel.name(kind), 'Pear');
  assert.deepEqual(panel.sessions(), original);
  await panel.save({ kind: 'updateCommand', id, enabled: false });
  assert.equal(panel.name(kind), undefined);
  await assert.rejects(panel.start(kind), /unavailable/);
  assert.deepEqual(panel.sessions(), original);
  const disabled = await open();
  assert.deepEqual(disabled.preferences.commands, [{ id, ...fields, name: 'Pear', enabled: false }]);
  assert.equal(disabled.name(kind), undefined);
  assert.deepEqual(disabled.sessions(), original);

  await disabled.save({ kind: 'updateCommand', id, enabled: true });
  assert.equal(disabled.name(kind), 'Pear');
  await disabled.save({ kind: 'removeCommand', id });
  assert.equal(disabled.name(kind), undefined);
  await assert.rejects(disabled.start(kind), /unavailable/);
  assert.deepEqual(disabled.sessions(), original);
  const removed = await open();
  assert.deepEqual(removed.preferences.commands, []);
  assert.equal(removed.name(kind), undefined);
  assert.deepEqual(removed.sessions(), original);
  await removed.start('terminal');
  assert.equal(records.length, 2);
  assert.deepEqual(records[1]!.command, ['/bin/ash']);
  assert.equal(requests.length, 3);
});

test('one saved command installs once in each fresh container', { timeout: 3000 }, async t => {
  const installed = new Set<string>();
  const installs: string[] = [];
  const { open, records } = agentFlow(t, (container, cmd) => {
    if (cmd[3] === 'lookup') {
      assert.equal(cmd[4], '/usr/bin/fruit');
      return installed.has(container) ? { code: 0, text: cmd[4] } : { code: 44, text: 'missing' };
    }
    assert.deepEqual(cmd, ['manager', 'add', 'fruit package', '--local']);
    installs.push(container);
    installed.add(container);
    return { code: 0, text: '' };
  });
  const fields = {
    name: 'Fruit', command: 'fruit run', arguments: '--mode "green pear"',
    installCommand: 'manager add', installArguments: '"fruit package" --local',
  };
  const settings = await open();
  const id = await settings.save({ kind: 'addCommand', ...fields });
  assert.ok(id);

  const expectedInstalls: string[] = [];
  let starts = 0;
  for (const container of ['dev-1', 'dev-2']) {
    const panel = await open(container);
    assert.deepEqual(panel.preferences.commands, [{ id, ...fields, enabled: true }]);
    assert.deepEqual(installs, expectedInstalls);
    expectedInstalls.push(container);
    for (let launch = 0; launch < 2; launch++) {
      await panel.start('saved:' + id);
      assert.deepEqual(installs, expectedInstalls);
      assert.equal(records.length, ++starts);
      assert.equal(records.at(-1)!.container, container);
      assert.deepEqual(records.at(-1)!.command, ['/usr/bin/fruit', 'run', '--mode', 'green pear']);
    }
  }
});
