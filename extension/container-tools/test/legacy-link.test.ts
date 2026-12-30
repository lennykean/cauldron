// Old project images stay mounted on both a cold Resume and an ordinary Start.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { EditorLink, type Streams } from '../../../cli/tools/editor-link.ts';
import type { AgentsAround } from '../src/agents/index.ts';
import { ProjectLink } from '../src/agents/link.ts';

const fixtures = new Map([
  ['vscode', 'export {}'],
  ['@cauldron/api-client', 'export class ApiError extends Error {}'],
  ['./editor.ts', 'export class VisibleEditor { dispose() {} }'],
  ['./changes.ts', 'export class ChangesInEditor { dispose() {} }'],
  ['./marks.ts', 'export class MarksInEditor {}'],
  ['./registration.ts', 'export const registerEditor = (_, env, signal) => env.register(signal)'],
  ['../../../agents/src/claude.ts', 'export const lockFile = ({pid}) => pid, TOKEN_HEADER = "", claudeServer = () => {}'],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const source = fixtures.get(specifier);
    return source && (specifier === 'vscode' || context.parentURL?.endsWith('/agents/index.ts'))
      ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      : next(specifier, context);
  },
});
const { connectAgents, followAgents } = await import('../src/agents/index.ts');
hooks.deregister();

const socket = '/tmp/cauldron-original.sock';
const usage = 'Usage: editor-link SOCKET\n';

function setup(error?: { code: number; message: string }, canSuspend = true) {
  const controller = new AbortController();
  const starts = new Map<string, number>();
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => ({ starts }),
    subscribe(callback: () => void) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  const change = (id?: string) => {
    if (id) starts.set(id, (starts.get(id) ?? 0) + 1);
    for (const listener of listeners) listener();
  };
  const ports: AbortSignal[] = [];
  const registrations: AbortSignal[] = [];
  const args: string[][] = [];
  const offers: string[] = [];
  const owners: number[] = [];
  const guests: { busy: boolean; closed: boolean; close(): void; closeIfIdle(): Promise<boolean> }[] = [];
  let failed = false;
  const cauldron = {
    async listen(container: string, _: unknown, { signal }: AbortController) {
      assert.equal(container, 'web-id');
      ports.push(signal);
      if (failed) throw new Error('Could not listen');
      return { port: 3600, connections: new ReadableStream() };
    },
  };
  const environment = {
    container: 'web-id',
    async register(signal: AbortSignal) { return 42 + registrations.push(signal); },
    spawn(path: string, argv: string[]) {
      assert.equal(path, '/opt/cauldron/libexec/editor-link');
      args.push(argv);
      const failure = args.length === 1 ? error : undefined;
      const ended = Promise.withResolvers<{ code: number; signal: null }>();
      const link = {
        pid: 85, busy: guests.length === 0, closed: false,
        handle() {},
        async run(_: unknown, { input }: { input: number }) { owners.push(input); return { exit: 0 }; },
        async closeIfIdle() {
          if (this.closed) throw new Error('ECONNRESET');
          if (this.busy) return false;
          this.close();
          return true;
        },
        close() { this.closed = true; ended.resolve({ code: 0, signal: null }); },
      };
      guests.push(link);
      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start(stream) { if (failure) stream.close(); else stream.enqueue(link); } }),
        stderr: new ReadableStream({ start(stream) {
          if (failure) stream.enqueue(new TextEncoder().encode(failure.message));
          stream.close();
        } }),
        ended: failure ? Promise.resolve({ code: failure.code, signal: null }) : ended.promise,
      };
    },
  };
  const memory = { get: () => ({}), update: async () => {} };
  const around = { socket, canSuspend, store, signal: controller.signal, offer: (address?: { socket: string }) => {
    if (address) offers.push(address.socket);
  } } as unknown as AgentsAround;
  const start = () => connectAgents(...[cauldron, environment, memory, around] as unknown as Parameters<typeof connectAgents>);
  const follow = async () => {
    const capture = followAgents(...[cauldron, environment, memory, around] as unknown as Parameters<typeof followAgents>);
    await capture('ready', false);
    return { capture, dispose: () => controller.abort() };
  };
  return {
    start, follow, args, offers, owners, ports, listeners, registrations, guests, change,
    closed: () => registrations.at(-1)?.aborted,
    fail(value: boolean) { failed = value; },
  };
}

test('only the old two-path usage failure retries once, keeping the same command socket and a live owner', async (t) => {
  t.mock.method(EditorLink, 'open', async ({ readable }: Streams) => {
    const { done, value } = await readable.getReader().read();
    if (done) throw new Error('EOF before hello');
    return value;
  });
  for (const old of [true, false]) {
    const f = setup(old ? { code: 2, message: usage } : undefined);
    const active = await f.start();
    try {
      assert.equal(f.args[0]?.[0], socket);
      assert.match(f.args[0]![1]!, /^\/dev\/shm\//);
      assert.deepEqual(f.args.slice(1), old ? [[socket]] : []);
      assert.deepEqual(f.offers, [socket]);
      assert.deepEqual(f.owners, [old ? 85 : 43]);
      assert.equal(f.closed(), old);
      await assert.rejects(active.capture('capture', true), {
        message: old ? 'Close the environment editor before suspending.' : 'Editor connection busy.',
      });
      await active.capture('capture', false);
      assert.equal(f.args.length, old ? 2 : 1);
    } finally {
      active.dispose();
    }
    assert.ok(f.closed());
  }
});

test('a different exit, a modern usage error and a one-path startup failure keep the original error', async () => {
  for (const [message, code, canSuspend] of [[usage, 1, true], [usage.trim() + ' [RUNTIME_SOCKET]', 2, true], [usage, 2, false]] as const) {
    const f = setup({ code, message }, canSuspend);
    await assert.rejects(f.start(), { message: `/opt/cauldron/libexec/editor-link has ended with ${code}: ${message.trim()}` });
    assert.equal(f.args.length, 1);
    assert.equal(f.args[0]?.length, canSuspend ? 2 : 1);
    assert.deepEqual(f.offers, []);
    if (canSuspend) assert.ok(f.closed());
  }
});

function helpers(t: import('node:test').TestContext) {
  let pending = Promise.withResolvers<void>();
  let delayed = false;
  t.mock.method(EditorLink, 'open', async ({ readable }: Streams) => {
    const { value } = await readable.getReader().read();
    if (delayed) await pending.promise;
    return value;
  });
  return {
    delay() { delayed = true; pending = Promise.withResolvers<void>(); },
    resume() { delayed = false; pending.resolve(); },
  };
}

test('rapid Stop and Start replace the dead helper and registration once before Suspend', async (t) => {
  helpers(t);
  const f = setup();
  const active = await f.follow();
  t.after(active.dispose);
  f.change('another-id');
  f.change();
  await assert.rejects(active.capture('busy', true), /busy/);
  assert.equal(f.ports.length, 1);
  f.guests[0]!.close();
  f.change('web-id');
  f.change();
  f.change('another-id');
  await active.capture('next', true);
  assert.deepEqual(f.owners, [43, 44]);
  assert.deepEqual(f.offers, [socket, socket]);
  assert.deepEqual(f.ports.map((signal) => signal.aborted), [true, false]);
  assert.deepEqual(f.registrations.map((signal) => signal.aborted), [true, false]);
  assert.equal(f.guests.length, 2);
  await active.capture('next', false);
  assert.equal(f.guests.length, 3);
  assert.equal(f.registrations.length, 2);
  f.guests[2]!.busy = true;
  await assert.rejects(active.capture('live', true), /busy/);
  assert.equal(f.guests.length, 3);
  active.dispose();
  assert.ok(f.registrations.every((signal) => signal.aborted));
  assert.equal(f.listeners.size, 0);
});

test('a failed replacement blocks capture until another run connects', async (t) => {
  helpers(t);
  const f = setup();
  const active = await f.follow();
  t.after(active.dispose);
  f.fail(true);
  f.change('web-id');
  await assert.rejects(active.capture('failed', true), /Could not listen/);
  await active.capture('failed', false);
  f.fail(false);
  f.change('web-id');
  await active.capture('next', true);
  assert.deepEqual(f.owners, [43, 44]);
  assert.equal(f.ports.length, 3);
});

test('a late guest cannot take over after another start or disposal', async (t) => {
  const h = helpers(t);
  for (const dispose of [true, false]) {
    const f = setup();
    const active = await f.follow();
    t.after(active.dispose);
    h.delay();
    f.change('web-id');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.guests.length, 2);
    if (dispose) active.dispose();
    else f.change('web-id');
    f.change();
    h.resume();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(f.guests[1]!.closed);
    assert.ok(f.registrations[1]!.aborted);
    assert.ok(f.ports[1]!.aborted);
    assert.deepEqual(f.offers, dispose ? [socket] : [socket, socket]);
    assert.deepEqual(f.owners, dispose ? [43] : [43, 45]);
    if (!dispose) await active.capture('fresh', true);
    active.dispose();
  }
});

test('an absent initial helper has nothing to park and can connect on the next start', async (t) => {
  helpers(t);
  const f = setup();
  f.fail(true);
  const active = await f.follow();
  t.after(active.dispose);
  await active.capture('empty', true);
  await active.capture('empty', false);
  assert.equal(f.registrations.length, 0);
  f.fail(false);
  f.change('web-id');
  await assert.rejects(active.capture('live', true), /busy/);
  assert.deepEqual(f.owners, [43]);
  assert.deepEqual(f.offers, [socket]);
});

test('a start during the idle check cannot confirm a stale hold', async (t) => {
  helpers(t);
  const f = setup();
  const active = await f.follow();
  t.after(active.dispose);
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  f.guests[0]!.closeIfIdle = () => {
    asked.resolve();
    return answer.promise;
  };
  const pending = active.capture('old', true);
  await asked.promise;
  f.change('web-id');
  answer.resolve(true);
  await assert.rejects(pending, /aborted|changed/i);
  await active.capture('old', false);
  await active.capture('new', true);
  assert.deepEqual(f.owners, [43, 44]);
});

test('a start between confirmation and freeze waits for the newest matching release', async (t) => {
  helpers(t);
  for (const absent of [false, true]) {
    const f = setup();
    f.fail(absent);
    const active = await f.follow();
    t.after(active.dispose);
    if (!absent) f.guests[0]!.busy = false;
    await active.capture('one', true);
    f.fail(false);
    f.change('web-id');
    f.change();
    await active.capture('two', true);
    await active.capture('one', false);
    f.change('another-id');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.ports.length, 1);
    assert.deepEqual(f.offers, absent ? [] : [socket]);
    await active.capture('two', false);
    assert.equal(f.ports.length, 2);
    assert.deepEqual(f.offers, absent ? [socket] : [socket, socket]);
    active.dispose();
  }
});

test('a release before the idle reply cannot leave the next start parked', async (t) => {
  helpers(t);
  const f = setup();
  const active = await f.follow();
  t.after(active.dispose);
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  f.guests[0]!.closeIfIdle = async () => {
    asked.resolve();
    const idle = await answer.promise;
    f.guests[0]!.close();
    return idle;
  };
  const hold = active.capture('early', true);
  await asked.promise;
  const release = active.capture('early', false);
  answer.resolve(true);
  await Promise.all([hold, release]);
  f.guests[1]!.close();
  f.change('web-id');
  await active.capture('later', true);
  assert.deepEqual(f.owners, [43, 44]);
  assert.equal(f.guests.length, 3);
});

test('a newer hold owns release even if the final busy check rejects it', async (t) => {
  helpers(t);
  const capture = ProjectLink.prototype.capture;
  t.mock.method(ProjectLink.prototype, 'capture', async function (this: ProjectLink, id: string, hold: boolean) {
    await capture.call(this, id, hold);
    if (hold && id === 'two') throw new Error('Editor connection busy.');
  });
  const f = setup();
  const active = await f.follow();
  t.after(active.dispose);
  f.guests[0]!.busy = false;
  await active.capture('one', true);
  await assert.rejects(active.capture('two', true), /busy/);
  f.change('web-id');
  await active.capture('one', false);
  assert.equal(f.ports.length, 1);
  await active.capture('two', false);
  assert.deepEqual(f.owners, [43, 44]);
});
