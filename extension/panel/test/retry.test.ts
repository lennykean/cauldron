import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { LIFECYCLE_CHANNEL } from '../src/environment.ts';
import { OffscreenEngineManager } from '../src/offscreen-host.ts';

test('a crashed engine cannot start a fresh session behind the startup controller', async () => {
  let broken!: (error: Error) => void;
  let opens = 0;
  const phases: string[] = [];
  const manager = new OffscreenEngineManager({
    openCauldron(options) {
      opens++;
      broken = options.onBroken;
      return {
        ready: Promise.resolve(),
        outcome: Promise.resolve({ kind: 'fresh-cold' }),
        async accept() {},
        async connect() { throw new Error('Unexpected connection'); },
        configureCheckpoints() {},
        async suspend() { throw new Error('Unexpected Suspend'); },
        async stop() {},
      };
    },
    async beforeAttach() {},
    publishPhase(_host, phase) { phases.push(phase); },
    async markExplicitStopUnderLock() {},
    onEngineAttached() {},
    onEngineDetached() {},
  });
  assert.equal((await manager.start('fresh', undefined, true)).phase, 'running');
  broken(new Error('Worker ended'));
  assert.equal(opens, 1);
  assert.equal(manager.queryPhase().phase, 'problem');
  assert.deepEqual(phases, ['starting', 'running', 'problem']);
});

test('the add-on editor offers retry after startup fails and both views recheck durable state', { timeout: 5000 }, async (t) => {
  // The browser message endpoint, dialog DOM and SharedWorker port are stand-ins.
  // Use the actual client subscription, action handler and EngineLink subclass.
  const broadcasts = new BroadcastChannel(LIFECYCLE_CHANNEL);
  const testHost = {
    calls: [] as string[],
    phase: undefined as string | undefined,
    click() {},
    async sendMessage({ type }: { type: string }) {
      testHost.calls.push(type);
      if (type === 'cauldron:get-state') return { ok: true, phase: 'problem', owner: 'worker', revision: 1 };
      if (type === 'cauldron:reconcile') {
        if (testHost.calls.length > 2) {
          broadcasts.postMessage({ type: 'cauldron:lifecycle-state', snapshot: { phase: 'suspended', owner: 'worker', revision: 2 } });
        }
        return { ok: true, result: { phase: 'suspended' } };
      }
      throw new Error('Unexpected action');
    },
  };
  const mocks = new Map([
    ['wxt/browser', 'export const browser = { runtime: globalThis.testHost };'],
    ['../../../editor/web/suspend-overlay.ts', `
      export class SuspendedOverlay {
        constructor({ onResume }) { globalThis.testHost.click = onResume }
        show({ phase }) { globalThis.testHost.phase = phase }
        close() { globalThis.testHost.phase = undefined }
      }`],
    ['../../../editor/web/engine.ts', `
      export class EngineLink {
        startAgain() { globalThis.testHost.calls.push('direct fresh start') }
      }`],
    ['./lifecycle.css', ''],
  ]);
  Reflect.set(globalThis, 'testHost', testHost);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = mocks.get(specifier);
      if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(specifier, context);
    },
  });
  let unsubscribe: (() => void) | undefined;
  t.after(() => {
    unsubscribe?.();
    broadcasts.close();
    hooks.deregister();
    Reflect.deleteProperty(globalThis, 'testHost');
  });

  const { openEngine } = await import('../src/engine.ts');
  const { attachExtensionLifecycleOverlay } = await import('../src/lifecycle-client.ts');
  const engine = openEngine({ onNewEngine() {}, onProblem() {} });
  const received = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  unsubscribe = attachExtensionLifecycleOverlay((state) => {
    if (state.phase === 'suspended') refreshed.resolve();
    received.resolve();
  });
  await received.promise;
  assert.equal(testHost.phase, 'unavailable');
  testHost.click();
  await refreshed.promise;
  assert.equal(testHost.phase, 'suspended');
  engine.startAgain();
  assert.deepEqual(testHost.calls, ['cauldron:reconcile', 'cauldron:get-state', 'cauldron:reconcile', 'cauldron:reconcile']);
});

test('failed attachment still publishes a terminal phase when recording the close also fails', async (t) => {
  const events: string[] = [];
  const calls = t.mock.method(console, 'error', () => {});
  const attachError = new Error('Docker info unavailable');
  const closeError = new Error('Close note unavailable');
  const manager = new OffscreenEngineManager({
    openCauldron() {
      return {
        ready: Promise.resolve(),
        outcome: Promise.resolve({ kind: 'fresh-cold' }),
        async accept() {},
        async connect() { throw new Error('Unexpected connection'); },
        configureCheckpoints() {},
        async suspend() { throw new Error('Unexpected Suspend'); },
        stop() { throw closeError; },
      };
    },
    async beforeAttach() { throw attachError; },
    publishPhase(_host, phase) { events.push(phase); },
    async markExplicitStopUnderLock() {},
    onEngineAttached() { throw new Error('Unexpected attachment'); },
    onEngineDetached() { events.push('detached'); },
  });
  const result = await manager.start('fresh');
  assert.equal(result.ok, false);
  assert.equal(result.error, attachError.message);
  assert.equal(result.phase, 'problem');
  assert.deepEqual(events, ['starting', 'detached', 'problem']);
  const logged = calls.mock.calls.flatMap((call) => call.arguments);
  assert.ok(logged.includes(attachError));
  assert.ok(logged.includes(closeError));
});
