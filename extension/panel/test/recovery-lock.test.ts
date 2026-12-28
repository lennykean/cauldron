// Exercise the real worker and offscreen entrypoints, plus the offscreen manager, with
// Node Web Locks. Chrome messaging, OPFS, service-worker lifecycle and machine are simulated.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { ENGINE, isWaiting } from '../../../editor/web/everything-coming.ts';
import type { ToolbarHost } from '../src/background-controller.ts';
import { RESTORE_BUSY, RESTORE_NEEDS_EDITOR, RESTORE_UNAVAILABLE } from '../src/environment.ts';

const mocks = new Map([
  ['wxt/browser', 'export const browser = new Proxy({}, {get(_, key) {return globalThis.fixture.browser[key];}});'],
  ['wxt/utils/define-background', 'export const defineBackground = run => run();'],
  ['@cauldron/api-client', 'export class DockerClient { async info() {} } export class MessageConnection {} export const messagePortChannel = () => {};'],
  ['../../../../../core/web/cauldron.ts', 'export const Cauldron = { open: () => globalThis.fixture.open() }, markExplicitStop = () => globalThis.fixture.mark();'],
  ['../../../../../editor/web/checkpoint-backups.ts', 'export const checkpointBackups = () => {}, prepareEditorRecovery = undefined;'],
  ['../../../../../editor/web/environment-settings.ts', 'export const watchEnvironmentSettings = () => {};'],
  ['../../../../../editor/web/windows.ts?worker&url', "export default './windows.js';"],
  ['../../../../../scry/src/extension/forward.ts', 'export function forwardToServiceWorker() {}'],
  ['../../../../scry/src/extension/service-worker.ts', 'export function helpScry() {}'],
  ['../../../../editor/web/everything-stream.ts', 'export function passDownloads() {}'],
  ['../background-controller.ts', 'export class BackgroundLifecycleController { constructor(host) { globalThis.fixture.host = host; } reconcile() {} }'],
]);

type Reply = { ok: boolean; error?: string; marked?: boolean };
type Listener = (message: object, sender: object, sendResponse: (reply: Reply) => void) => void;

async function addon(t: TestContext) {
  const opened = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const state = {
    host: undefined as unknown as ToolbarHost,
    listener: undefined as unknown as Listener,
    starts: 0, marks: 0, replacing: false, unreadable: false,
    browser: {
      sidePanel: { setPanelBehavior() {} },
      offscreen: { async hasDocument() { return true; } },
      runtime: {
        onMessage: { addListener(callback: Listener) { state.listener = callback; } },
        onStartup: { addListener() {} }, onInstalled: { addListener() {} },
        async sendMessage() {},
      },
    },
    mark() { state.marks++; },
    open() {
      state.starts++;
      opened.resolve();
      return {
        ready: ready.promise,
        outcome: Promise.resolve({ kind: 'fresh-cold' }),
        connect: async () => ({ disconnect() {} }), configureCheckpoints() {},
      };
    },
    send(type = 'cauldron:start-engine') {
      return new Promise<Reply>(resolve => state.listener({ type, mode: 'fresh', automatic: false, filesOnly: false }, {}, resolve));
    },
    opened, ready,
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = specifier.endsWith('/core/web/probe.ts')
        ? 'export const probeDurableState = undefined, markExplicitStop = () => globalThis.fixture.mark();'
        : mocks.get(specifier);
      if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(specifier, context);
    },
  });
  const globals = {
    fixture: state, self: {}, document: { querySelector: () => null },
    chrome: { storage: { session: { get: async () => ({}) } } },
    location: new URL('https://example.invalid/'),
    SharedWorker: class { port = { postMessage() {} }; },
    BroadcastChannel: class {},
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  Object.defineProperty(navigator, 'storage', { configurable: true, value: {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        async getFileHandle() {
          if (state.unreadable) throw new DOMException('busy', 'UnknownError');
          if (!state.replacing) throw new DOMException('missing', 'NotFoundError');
          return {};
        },
      }),
    }),
  } });
  t.mock.method(console, 'error', () => {});
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(navigator, 'storage');
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await import('../src/entrypoints/background.ts?' + crypto.randomUUID());
  await import('../src/entrypoints/offscreen/main.ts?' + crypto.randomUUID());
  return state;
}

test('the background reports unknown restore status before requesting Start', async t => {
  const state = await addon(t);
  state.unreadable = true;
  await assert.rejects(state.host.startOffscreen('fresh', undefined, false, false, false), { message: RESTORE_UNAVAILABLE });
});

for (const [condition, message] of [['replacing', RESTORE_NEEDS_EDITOR], ['unreadable', RESTORE_UNAVAILABLE]] as const) {
  test('offscreen refuses a late Start when the marker is ' + condition + ' and permits retry', async t => {
    const state = await addon(t);
    state.ready.resolve();
    assert.equal(await isWaiting(), false);
    state[condition] = true;
    const refused = await state.send();
    assert.equal(refused.ok, false);
    assert.equal(refused.error, message);
    assert.equal(state.starts, 0);
    state[condition] = false;
    assert.equal((await state.send()).ok, true);
    assert.equal(state.starts, 1);
  });
}

test('offscreen refuses Start while the backup owns the engine', async t => {
  const state = await addon(t);
  state.ready.resolve();
  await navigator.locks.request(ENGINE, async () => {
    const refused = await state.send();
    assert.equal(refused.error, RESTORE_BUSY);
    assert.equal(state.starts, 0);
  });
  assert.equal((await state.send()).ok, true);
});

test('offscreen holds the backup lock from marker check through machine startup', async t => {
  const state = await addon(t);
  const starting = state.send();
  await state.opened.promise;
  const busy = await navigator.locks.request(ENGINE, { ifAvailable: true }, lock => lock === null);
  state.ready.resolve();
  assert.equal((await starting).ok, true);
  assert.equal(busy, true);
  await navigator.locks.request(ENGINE, { ifAvailable: true }, lock => assert.ok(lock));
});

test('both Stop fallbacks leave a partial folder untouched', async t => {
  const state = await addon(t);
  state.replacing = true;
  const stopped = await state.send('cauldron:stop-explicit');
  assert.equal(stopped.marked, false);
  await assert.rejects(state.host.markExplicitStop(true), { message: RESTORE_NEEDS_EDITOR });
  assert.equal(state.marks, 0);
  state.replacing = false;
  await state.host.markExplicitStop(true);
  assert.equal(state.marks, 1);
});

test('two views can share the same in-flight Start without reporting a backup', async t => {
  const state = await addon(t);
  const first = state.send();
  await state.opened.promise;
  const second = state.send();
  state.ready.resolve();
  const replies = await Promise.all([first, second]);
  assert.deepEqual(replies.map(reply => reply.ok), [true, true]);
  assert.equal(state.starts, 1);
});
