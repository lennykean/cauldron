// Page terminals with a replacement engine client. Real terminals and checkpointing are tested in the page.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { ConnectionError, type NewTerminal, type Terminal } from '@cauldron/api-client';
import type { TerminalOrder } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';
import { STARTERS, type Clients, type Place } from '../place.ts';
import { HERE } from '../terminals/addresses.ts';
import { Terminals } from '../terminals/index.ts';

const place: Place = { name: 'shop', isEnvironment: true, containerName: 'shop-dev', container: 'shop-1', folder: '/workspaces/shop', home: '/root', isOff: false };
const order: TerminalOrder = { profile: HERE, args: [], folder: '/workspaces/shop/lib', variables: async () => ({ COLOR: 'red' }), folders: [], columns: 92, rows: 27, keep: true, isTask: false };
const socket = '/tmp/first-window.sock';

function fixture() {
  const requests: NewTerminal[] = [];
  const ordinary: string[][] = [];
  const records: Terminal[] = [];
  const events: string[] = [];
  const queries = { list: async () => records, own: false, rebuilt: false, place: { ...place } };
  const failedAttach = Promise.withResolvers<void>();
  const link: { suspension?: AbortSignal; attachFailure?: ConnectionError } = {};
  const sizes: { width: number; height: number }[] = [];
  const screens: ReadableStreamDefaultController<Uint8Array>[] = [];
  let version = new AbortController();
  let generation = 0;
  const replace = () => {
    // onNewEngine ends the previous clients before it publishes their replacements.
    version.abort();
    version = new AbortController();
    generation++;
  };
  const clients = (): Clients => {
    const current = generation;
    const say = (what: string) => void events.push(current + ' ' + what);
    return {
      gone: version.signal,
      get suspension() { return link.suspension; },
      docker: {
        containers: {
          list: async () => queries.own ? [{ Id: 'own', Names: ['/local'], Labels: { 'cauldron.terminal.number': '15' } }] : [],
          inspect: async (id: string) => ({ State: { Running: id !== 'shop-1' }, Config: {} }),
        },
        exec: {
          async create(_container: string, { Cmd }: { Cmd: string[] }) {
            ordinary.push(Cmd);
            return { Id: 'short' };
          },
          async start() { return { input: new WritableStream(), output: new ReadableStream({ start: (controller) => controller.close() }) }; },
          async inspect(id: string) {
            const record = records.find((item) => item.id === id);
            return { Pid: record?.pid ?? 42, ExitCode: id === 'short' ? 0 : record?.state === 'ended' ? 137 : null };
          },
          async resize(id: string, { width, height }: { width: number; height: number }) { say('resize ' + id + ' ' + width + 'x' + height); },
        },
      },
      cauldron: {
        environments: { async *followList() { yield [{ name: 'shop', state: 'running', container: 'shop-2', user: null, variables: {} }]; } },
        files: { read: async () => new Uint8Array() },
        kill: async (id: string, name: string) => say(name + ' ' + id),
        terminals: {
          async create(request: NewTerminal) {
            const id = 'exec-' + requests.push(request);
            records.push({ id, container: request.container, command: request.exec.Cmd, state: 'running', pid: queries.rebuilt ? 83 : 42, labels: request.labels, clients: 0, columns: 92, rows: 27 } as Terminal);
            return id;
          },
          async attach(id: string, { signal, size }: { signal: AbortSignal; size: { width: number; height: number } }) {
            sizes.push(size);
            say('attach ' + id);
            if (link.attachFailure) {
              failedAttach.resolve();
              throw link.attachFailure;
            }
            const output = new ReadableStream<Uint8Array>({
              start(controller) {
                screens.push(controller);
                controller.enqueue(new TextEncoder().encode(current ? 'old output\r\n# ' : '# '));
                signal.addEventListener('abort', () => controller.error(signal.reason));
              },
            });
            const input = new WritableStream<Uint8Array>({ write: (bytes) => say('type ' + new TextDecoder().decode(bytes)) });
            return { input, output };
          },
          list: () => queries.list(),
          remove: async (id: string) => say('remove ' + id),
        },
      },
    } as unknown as Clients;
  };
  const look = async () => ({ container: 'shop-1', user: 'sam', runAs: '1001', env: { PATH: STARTERS }, home: '/home/sam', shell: '/bin/ash' });
  const open = (options: Partial<Place> = {}, address: string | null = socket, proxy = false) => {
    queries.place = { ...place, ...options };
    const page = new Terminals({ place: queries.place, clients, enter: look, look, usesProxy: proxy });
    if (address) page.offerEditor(address);
    return page;
  };
  return { open, replace, records, requests, ordinary, screens, events, sizes, queries, link, failedAttach };
}

test('a mounted shell accepts input through two engine changes without repeating a command', { timeout: 4000 }, async () => {
  const { open, requests, ordinary, replace, screens, events, link } = fixture();
  const page = open();
  const shell = page.start(order);
  const reader = shell.output.getReader();
  assert.deepEqual(await shell.started, { pid: 42, title: 'shop-dev', folder: order.folder });
  assert.equal((await reader.read()).value, '# ');
  assert.equal(shell.mark, String(shell.id));
  assert.ok(shell.id > 0);
  assert.deepEqual(ordinary, []);
  const { container, exec } = requests[0]!;
  assert.equal(container, place.container);
  assert.deepEqual(exec.Cmd, ['/bin/ash']);
  assert.equal(exec.WorkingDir, order.folder);
  assert.equal(exec.User, '1001');
  assert.deepEqual(exec.ConsoleSize, [27, 92]);
  for (const entry of ['CAULDRON_EDITOR=' + socket, 'CAULDRON_TERMINAL=' + shell.id, 'COLOR=red', 'TERM=xterm-256color']) assert.ok(exec.Env?.includes(entry), entry);
  shell.write('keep=original\r');
  await turn();
  for (const cycle of [1, 2]) {
    if (cycle === 2) {
      // The port can close at Suspend, before the page knows which engine will resume it.
      link.suspension = new AbortController().signal;
      screens.at(-1)!.error(new ConnectionError('The connection was closed'));
      await turn();
    }
    replace();
    link.suspension = undefined;
    shell.write('echo $keep ' + cycle + '\r');
    assert.equal((await reader.read()).value, '\x18\x1bc', 'the next picture replaces the old screen');
    assert.equal((await reader.read()).value, 'old output\r\n# ');
    assert.equal(await page.socket(), socket);
    await turn();
  }
  shell.resize(120, 40);
  shell.signal('SIGINT');
  shell.close();
  assert.equal((await reader.read()).done, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(events, [
    '0 attach exec-1', '0 type keep=original\r',
    '1 attach exec-1', '1 type echo $keep 1\r',
    '2 attach exec-1', '2 type echo $keep 2\r',
    '2 resize exec-1 120x40', '2 SIGINT exec-1', '2 remove exec-1',
  ]);
});

for (const where of ['first attach', 'output', 'refused Suspend', 'attach after Resume'] as const) {
  test('an isolated connection error ends the project terminal on ' + where, { timeout: 2000 }, async () => {
    const { open, requests, screens, events, link, replace, failedAttach } = fixture();
    // The failing request and a closed port can carry exactly the same error text.
    const failure = new ConnectionError('The connection was closed');
    if (where === 'first attach') link.attachFailure = failure;
    const shell = open().start(order);
    const output = Array.fromAsync(shell.output);
    if (where === 'first attach') {
      shell.write('early input\r');
    } else {
      await shell.started;
      if (where === 'attach after Resume') {
        link.attachFailure = failure;
        replace();
      } else if (where === 'refused Suspend') {
        const attempt = new AbortController();
        link.suspension = attempt.signal;
        screens[0]!.error(failure);
        await turn();
        attempt.abort();
        link.suspension = undefined;
      } else screens[0]!.error(failure);
    }
    if (link.attachFailure) await failedAttach.promise;
    // The same client stays live. Both promises must settle without waiting for an unrelated new engine.
    await turn();
    const settlement = (promise: Promise<unknown>) => Promise.race([promise.then(() => 'resolved', () => 'rejected'), turn().then(() => 'pending')]);
    assert.equal(await settlement(shell.started), where === 'first attach' ? 'rejected' : 'resolved');
    assert.equal(await settlement(shell.ended), 'rejected');
    await assert.rejects(shell.ended, /connection was closed/i);
    await output;
    shell.write('never forward this\r');
    replace();
    await turn();
    assert.equal(requests.length, 1);
    assert.deepEqual(events, where === 'attach after Resume' ? ['0 attach exec-1', '1 attach exec-1'] : ['0 attach exec-1']);
  });
}

for (const change of ['missing', 'container', 'labels', 'created', 'ended'] as const) {
  test('no input or new shell when the original terminal is unavailable on Resume: ' + change, { timeout: 3000 }, async () => {
    const { open, requests, records, replace, events } = fixture();
    const shell = open().start(order);
    const output = Array.fromAsync(shell.output);
    await shell.started;
    assert.equal(requests.length, 1);
    const old = records[0]!;
    if (change === 'missing') old.id = 'different-id';
    else if (change === 'container') old.container = 'replacement';
    else if (change === 'labels') old.labels = {};
    else old.state = change;
    replace();
    shell.write('never send\r');
    await assert.rejects(shell.ended, /shell unavailable/i);
    await output;
    shell.close();
    assert.equal(requests.length, 1);
    assert.deepEqual(events, ['0 attach exec-1']);
  });
}

test('tasks, explicit commands, shell arguments, proxy and non-project shells stay with Docker exec', async () => {
  const { open, requests, ordinary } = fixture();
  const page = open();
  for (const launch of [
    () => page.start({ ...order, isTask: true, args: ['-c', 'test'] }),
    () => page.start({ ...order, command: 'build' }),
    () => page.start({ ...order, args: ['-c', 'run'] }),
    () => open({}, socket, true).start(order),
    () => open({ isEnvironment: false }).start(order),
  ]) {
    const shell = launch();
    await Array.fromAsync(shell.output);
    assert.equal(await shell.ended, 0);
    assert.equal(shell.id, 0);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(ordinary, [['/bin/ash', '-c', 'test'], ['build'], ['/bin/ash', '-c', 'run'], ['/bin/ash'], ['/bin/ash']]);
});

test('a reopened project reclaims only its own live shell, once, at the original size', { timeout: 3000 }, async (t) => {
  const locks = browser(t);
  const { open, records, replace, requests, events, sizes } = fixture();
  const first = open().start(order);
  const previous = Array.fromAsync(first.output);
  await first.started;
  first.leave();
  await previous;
  assert.equal(records.length, 1);
  replace();
  const original = records[0]!;
  records.push({ ...original, id: 'agent', labels: { 'cauldron.agent': 'terminal' } });
  locks.clear(); // The previous page has closed.
  assert.deepEqual((await open({ container: 'new' }).left())?.programs, []);
  assert.deepEqual((await open({ name: 'other' }).left())?.programs, []);
  locks.clear();
  const page = open();
  assert.deepEqual((await page.left())?.programs, [{ id: first.id, pid: 42, title: 'shop-dev', folder: order.folder }]);
  assert.deepEqual((await open({}, '/tmp/other-window.sock').left())?.programs, []);
  const shell = page.attach(first.id)!;
  assert.equal(page.attach(first.id), undefined);
  assert.equal(shell.mark, first.mark);
  assert.deepEqual(await shell.started, await first.started);
  shell.close();
  assert.equal(requests.length, 1);
  assert.deepEqual(events, ['0 attach exec-1', '1 attach exec-1', '1 remove exec-1']);
  assert.deepEqual(sizes, [{ width: 92, height: 27 }, { width: 92, height: 27 }]);
});

for (const valid of [true, false]) {
  test('closing during Resume waits for a verified shell before removal: ' + (valid ? 'same' : 'stale'), { timeout: 3000 }, async () => {
    const { open, queries, records, replace, events } = fixture();
    const shell = open().start(order);
    const output = Array.fromAsync(shell.output);
    await shell.started;
    const listed = Promise.withResolvers<Terminal[]>();
    const checking = Promise.withResolvers<void>();
    queries.list = () => {
      checking.resolve();
      return listed.promise;
    };
    replace();
    await checking.promise;
    shell.close();
    assert.deepEqual(events, ['0 attach exec-1']);
    if (!valid) records[0]!.container = 'replacement';
    listed.resolve(records);
    await output;
    await turn();
    assert.deepEqual(events, valid ? ['0 attach exec-1', '1 remove exec-1'] : ['0 attach exec-1']);
  });
}

function browser(t: TestContext) {
  const locks = new Set<string>();
  const replace = (key: string, value: unknown) => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  replace('navigator', { locks: {
    async request(name: string, options: LockOptions, grant: LockGrantedCallback<unknown>) {
      if (locks.has(name)) {
        if (options.ifAvailable) return grant(null);
        return new Promise((_resolve, reject) => options.signal!.addEventListener('abort', () => reject(options.signal!.reason)));
      }
      locks.add(name);
      return grant({ name, mode: 'exclusive' });
    },
  } });
  for (const key of ['localStorage', 'sessionStorage']) {
    const store = new Map<string, string>();
    replace(key, { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
  }
  return locks;
}

test('reloading a second window finds its own project shell while a duplicate gets a separate socket', { timeout: 3000 }, async (t) => {
  const locks = browser(t);
  const { open } = fixture();
  const first = await open({}, null).socket();
  const second = open({}, null);
  const address = await second.socket();
  assert.notEqual(address, first);
  const shell = second.start(order);
  const output = Array.fromAsync(shell.output);
  await shell.started;
  shell.leave();
  await output;
  // Only the second page closed. The first still holds its lock.
  for (const name of [...locks].slice(1)) locks.delete(name);
  const next = open({}, null);
  assert.equal(await next.socket(), address);
  assert.deepEqual((await next.left())?.programs.map(({ id }) => id), [shell.id]);
  // Duplicating a browser tab copies its sessionStorage while the original still holds its lock.
  const duplicate = open({}, null);
  assert.ok(![address, first].includes(await duplicate.socket()));
  assert.deepEqual((await duplicate.left())?.programs, []);
});

test('the editor can offer a different socket when the original is busy', async (t) => {
  const locks = browser(t);
  const { open } = fixture();
  const page = open({}, null);
  assert.notEqual(await page.socket(), socket);
  page.offerEditor(socket);
  page.offerEditor();
  assert.equal(await page.socket(), socket);
  locks.clear();
  assert.equal(await open({}, null).socket(), socket);
});

test('a failed project list still returns the other terminals and a diagnostic', async (t) => {
  browser(t);
  const { open, queries } = fixture();
  queries.own = true;
  queries.list = async () => { throw new Error('engine not answering'); };
  const left = await open().left();
  assert.deepEqual(left?.programs, [{ id: 15, pid: 0, title: 'local', folder: '/root' }]);
  assert.equal(left?.failed, true);
});

test('a replacement engine during discovery is queried once with its own client', async (t) => {
  browser(t);
  const { open, queries, replace } = fixture();
  let calls = 0;
  queries.list = async () => {
    if (++calls === 1) {
      replace();
      throw new Error('previous engine ended');
    }
    return [];
  };
  const left = await open().left();
  assert.deepEqual(left?.programs, []);
  assert.ok(!left.failed);
  assert.equal(calls, 2);
});

for (const first of ['panel', 'editor']) {
  test(first + ' can start recovery before the other without claiming the same shell', { timeout: 3000 }, async (t) => {
    const locks = browser(t);
    const { open, queries, requests, records, sizes } = fixture();
    const original = open();
    const editor = original.start(order);
    const panel = original.start(order);
    const originalOutput = Promise.all([Array.fromAsync(editor.output), Array.fromAsync(panel.output)]);
    await Promise.all([editor.started, panel.started]);
    editor.leave();
    panel.leave();
    await originalOutput;
    locks.clear();
    let calls = 0;
    queries.list = async () => { calls++; return records; };
    const { terminalRecovery, restoredMark } = await import('../../../editor/overlay/src/vs/code/browser/chromeExtension/page-programs.ts');
    const inputs = Promise.withResolvers<number[]>();
    // A hidden panel uses the fallback grid until it opens. The editor is already laid out.
    const grid = (id: number) => id === panel.id ? { cols: 80, rows: 30 } : { cols: 138, rows: 40 };
    const recovery = terminalRecovery(open(), () => inputs.promise, () => assert.fail('recovery failed'), grid);
    const before = first === 'panel' ? recovery.panel() : undefined;
    const start = await recovery.editor(editor.id, 42);
    const attached = start();
    assert.equal(restoredMark(editor.id), editor.mark);
    inputs.resolve([editor.id]);
    const layout = await (before ?? recovery.panel());
    assert.deepEqual(layout?.programs.map(({ id }) => id), [panel.id]);
    assert.throws(await recovery.editor(editor.id, 42), /unavailable/i);
    assert.throws(await recovery.editor(panel.id, 101), /unavailable/i);
    const fromPanel = recovery.attach(panel.id);
    const output = Promise.all([Array.fromAsync(attached.output), Array.fromAsync(fromPanel.output)]);
    await Promise.all([attached.started, fromPanel.started]);
    assert.equal(calls, 3, 'one inventory then one verification per attachment');
    assert.equal(requests.length, 2);
    assert.deepEqual(sizes.slice(2), [{ width: 138, height: 40 }, { width: 80, height: 30 }], 'the cursor in each picture must match the receiving screen');
    attached.close();
    fromPanel.close();
    await output;
    assert.equal(restoredMark(editor.id), undefined);
  });
}

test('a lost inventory never starts a replacement command and lets the workbench connect', async (t) => {
  browser(t);
  const { open, queries, requests, ordinary } = fixture();
  queries.list = async () => { throw new Error('engine unavailable'); };
  const { terminalRecovery } = await import('../../../editor/overlay/src/vs/code/browser/chromeExtension/page-programs.ts');
  let warnings = 0;
  const recovery = terminalRecovery(open(), async () => [], () => warnings++);
  assert.throws(await recovery.editor(345, 42), /unavailable/i);
  assert.deepEqual((await recovery.panel())?.programs, []);
  assert.equal(warnings, 1);
  assert.deepEqual(requests, []);
  assert.deepEqual(ordinary, []);
});

test('a project rebuild updates the editor PID once and the rebuilt shell can resume and reload', { timeout: 3500 }, async (t) => {
  const locks = browser(t);
  const { open, queries, screens, events, records, requests, replace } = fixture();
  const shell = open().start(order);
  const output = Array.fromAsync(shell.output);
  const reported: number[] = [];
  const ready = Promise.withResolvers<void>();
  shell.onRestart = ({ pid }) => { reported.push(pid); ready.resolve(); };
  assert.equal((await shell.started).pid, 42);
  queries.rebuilt = true;
  queries.place.container = 'shop-2'; // The same Place object changes when the page observes the rebuild.
  records[0]!.state = 'ended';
  screens[0]!.close();
  await ready.promise;
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.container, 'shop-2');
  assert.deepEqual(reported, [83]);
  replace();
  await turn();
  assert.deepEqual(events, ['0 attach exec-1', '0 attach exec-2', '1 attach exec-2']);
  assert.deepEqual(reported, [83]);
  shell.leave();
  await output;
  locks.clear();
  const { terminalRecovery } = await import('../../../editor/overlay/src/vs/code/browser/chromeExtension/page-programs.ts');
  const recovery = terminalRecovery(open({ container: 'shop-2' }), async () => [shell.id], () => assert.fail('inventory'));
  assert.throws(await recovery.editor(shell.id, 42), /unavailable/i);
  const attached = (await recovery.editor(shell.id, reported[0]!))();
  assert.equal((await attached.started).pid, 83);
  attached.close();
  assert.equal(requests.length, 2);
});

test('a shell launched before editor-link changes the socket still belongs to its original window', async (t) => {
  const locks = browser(t);
  const { open } = fixture();
  const page = open({}, null);
  const shell = page.start(order);
  const output = Array.fromAsync(shell.output);
  await shell.started;
  page.offerEditor(socket);
  shell.leave();
  await output;
  locks.clear();
  const restored = open({}, null);
  assert.equal(await restored.socket(), socket);
  assert.deepEqual((await restored.left())?.programs.map(({ id }) => id), [shell.id]);
});
