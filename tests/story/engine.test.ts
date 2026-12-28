import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { ApiError, DockerClient, MessageConnection, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { begin, engineOf, ignoreClosed, run } from './containers.ts';
import { portOf } from './engine.ts';

// Only the browser is scripted. The ports and both ways of talking to them are the real ones.
class Browser extends EventEmitter {
  connected = true;
  async waitForTarget() { return { url: () => 'about:blank' }; }
  disconnect() {
    this.connected = false;
    this.emit('disconnected');
  }
}

function tab(
  browser: Browser,
  {
    failInspect = false,
    inspectStatus,
    inspectBody,
    execOutput = '',
  }: { failInspect?: boolean; inspectStatus?: number; inspectBody?: unknown; execOutput?: string } = {},
) {
  const sent = Promise.withResolvers<void>();
  let gone = () => {};
  let execs = 0;
  let receive: (packet: { text: string; data?: string }) => void;
  const events = Object.assign(new EventEmitter(), {
    closed: false,
    browser: () => browser,
    isClosed: (): boolean => events.closed,
    async exposeFunction(name: string, fn: typeof receive) {
      if (name.endsWith('Receive')) receive = fn;
      else gone = fn as () => void;
    },
    async evaluate(_fn: unknown, _name: string, data: string | { text: string }) {
      if (typeof data === 'string') return true; // An engine has taken the port.
      const { type, id, path } = JSON.parse(data.text);
      if (type !== 'request') return;
      if (path === '/waiting') return sent.resolve();
      if (/\/containers\/[^/]+\/exec$/.test(path)) {
        const body = Buffer.from(JSON.stringify({ Id: `exec-${++execs}` })).toString('base64');
        receive({ text: JSON.stringify({ type: 'response', id, status: 201, headers: { 'content-type': 'application/json' }, input: false }) });
        receive({ text: JSON.stringify({ type: 'data', id }), data: body });
        receive({ text: JSON.stringify({ type: 'end', id }) });
        return;
      }
      if (/\/exec\/[^/]+\/start$/.test(path)) {
        receive({ text: JSON.stringify({ type: 'response', id, status: 200, headers: {}, input: true }) });
        if (execOutput) {
          receive({ text: JSON.stringify({ type: 'data', id }), data: Buffer.from(execOutput).toString('base64') });
        }
        if (failInspect || inspectStatus !== undefined || inspectBody !== undefined) receive({ text: JSON.stringify({ type: 'end', id }) });
        return;
      }
      if (/\/exec\/[^/]+\/json$/.test(path)) {
        const status = inspectStatus ?? (failInspect ? 500 : 200);
        const body = Buffer.from(JSON.stringify(inspectBody ?? (failInspect ? { message: 'boom' } : { ExitCode: 0 }))).toString('base64');
        receive({ text: JSON.stringify({ type: 'response', id, status, headers: { 'content-type': 'application/json' }, input: false }) });
        receive({ text: JSON.stringify({ type: 'data', id }), data: body });
        receive({ text: JSON.stringify({ type: 'end', id }) });
        return;
      }
      assert.match(path, /\/_ping$/);
      receive({ text: JSON.stringify({ type: 'response', id, status: 200, headers: {}, input: false }) });
      receive({ text: JSON.stringify({ type: 'end', id }) });
    },
  });
  return { page: events as unknown as Page, events, sent: sent.promise, gone: () => gone() };
}

for (const end of ['page close', 'browser disconnect', 'engine gone']) {
  test(end + ' rejects pending requests and releases the story port', { timeout: 2000 }, async t => {
    const browser = new Browser();
    const a = tab(browser);
    const b = tab(browser);
    t.after(() => { a.gone(); b.gone(); });
    const engine = await engineOf(a.page);
    const port = await portOf(b.page);
    const docker = new DockerClient(new MessageConnection(messagePortChannel(port)));
    await engine.docker.ping();
    await docker.ping();
    const request = () => engine.connection.request({ method: 'GET', path: '/waiting' });
    const rejected = assert.rejects(request(), { name: 'ConnectionError', message: 'The connection was closed' });
    await a.sent;
    if (end === 'page close') a.events.emit('close');
    if (end === 'browser disconnect') browser.disconnect();
    if (end === 'engine gone') a.gone();
    await rejected;
    await assert.rejects(request(), { name: 'ConnectionError', message: 'The connection is closed' });
    if (end !== 'browser disconnect') {
      await docker.ping();
      const released = b.events.listenerCount('close') ? once(b.events, 'removeListener') : undefined;
      const closed = new Promise<void>(resolve => port.addEventListener('close', () => resolve(), { once: true }));
      port.close();
      await Promise.all([closed, released]);
    }
    assert.equal(a.events.listenerCount('close'), 0);
    assert.equal(b.events.listenerCount('close'), 0);
    assert.equal(browser.listenerCount('disconnected'), 0);
  });
}

test('a closed page cannot open a port', async t => {
  const browser = new Browser();
  const { page, events, gone } = tab(browser);
  t.after(gone);
  events.closed = true;
  await assert.rejects(portOf(page), /closed/);
  assert.equal(events.listenerCount('close'), 0);
  assert.equal(browser.listenerCount('disconnected'), 0);
});

test('a page that closes during setup leaves no listeners', async t => {
  const browser = new Browser();
  const { page, events, gone } = tab(browser);
  t.after(gone);
  events.evaluate = async () => {
    events.closed = true;
    throw new Error('Target closed');
  };
  await assert.rejects(portOf(page), /closed during setup/);
  assert.equal(events.listenerCount('close'), 0);
  assert.equal(browser.listenerCount('disconnected'), 0);
});

test('begin keeps an unawaited program quiet when the page closes, while awaiting ended still rejects', { timeout: 2000 }, async t => {
  const browser = new Browser();
  const a = tab(browser);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
    a.gone();
  });
  const engine = await engineOf(a.page);
  await begin(engine, 'box', 'sleep 100');
  const watched = await begin(engine, 'box', 'sleep 100');
  a.events.emit('close');
  await assert.rejects(watched.ended, { name: 'ConnectionError', message: 'The connection was closed' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});

test('begin still reports a non-ConnectionError failure of an unawaited program', { timeout: 2000 }, async t => {
  const browser = new Browser();
  const a = tab(browser, { failInspect: true });
  // Node's test runner fails any test that emits unhandledRejection; capture it here and restore on exit.
  const prior = process.rawListeners('unhandledRejection') as ((...args: unknown[]) => void)[];
  process.removeAllListeners('unhandledRejection');
  const seen = Promise.withResolvers<unknown>();
  const onUnhandled = (reason: unknown) => seen.resolve(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
    for (const listener of prior) process.on('unhandledRejection', listener);
    a.gone();
  });
  const engine = await engineOf(a.page);
  await begin(engine, 'box', 'echo hi');
  const reason = await seen.promise;
  assert.ok(reason instanceof Error);
  assert.equal(reason.name, 'ApiError');
  assert.match(reason.message, /boom/);
});

test('run requires exit code 0 and rejects partial output when exec status goes missing', { timeout: 2000 }, async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // Exit 0 resolves with output.
  {
    const a = tab(new Browser(), { inspectBody: { ExitCode: 0 }, execOutput: 'ok output' });
    t.after(a.gone);
    assert.equal(await run(await engineOf(a.page), 'box', 'echo ok'), 'ok output');
  }
  // Exit 1 rejects with exit code and output.
  {
    const a = tab(new Browser(), { inspectBody: { ExitCode: 1 }, execOutput: 'bad output' });
    t.after(a.gone);
    await assert.rejects(run(await engineOf(a.page), 'box', 'false'), /ended with 1:[\s\S]*bad output/);
  }
  // Null exit code rejects instead of treating null as 0.
  {
    const a = tab(new Browser(), { inspectBody: { ExitCode: null }, execOutput: 'partial null' });
    t.after(a.gone);
    await assert.rejects(run(await engineOf(a.page), 'box', 'work'), /no exit code[\s\S]*partial null/);
  }
  // Missing exec (404) rejects with reason and partial output, with no unhandled rejection.
  {
    const a = tab(new Browser(), { inspectStatus: 404, inspectBody: { message: 'No such exec instance' }, execOutput: 'partial output' });
    t.after(a.gone);
    await assert.rejects(run(await engineOf(a.page), 'box', 'work'), /lost its exit status \(No such exec instance\)[\s\S]*partial output/);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});

test('begin lets a deliberately removed container ignore 404 while keeping unexpected 404 loud by default', { timeout: 2000 }, async t => {
  const prior = process.rawListeners('unhandledRejection') as ((...args: unknown[]) => void)[];
  process.removeAllListeners('unhandledRejection');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
    for (const listener of prior) process.on('unhandledRejection', listener);
  });

  // Deliberately removed container opts in to ignoring 404.
  const removed = tab(new Browser(), { inspectStatus: 404, inspectBody: { message: 'No such exec instance' } });
  t.after(removed.gone);
  const ignoreRemoved = (error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return;
    ignoreClosed(error);
  };
  const prog = await begin(await engineOf(removed.page), 'crowd', 'exec sleep 100000', { ignoreError: ignoreRemoved });
  await assert.rejects(prog.ended, { name: 'ApiError', status: 404 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);

  // Default begin still reports a 404 loudly when not expected.
  const unexpected = tab(new Browser(), { inspectStatus: 404, inspectBody: { message: 'No such exec instance' } });
  t.after(unexpected.gone);
  await begin(await engineOf(unexpected.page), 'flock', 'exec sleep 100000');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(unhandled.length, 1);
  const unexpectedReason: unknown = unhandled[0];
  assert.ok(unexpectedReason instanceof ApiError && unexpectedReason.status === 404);
});
