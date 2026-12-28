import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('the top-level checkpoint alert stays outside the inert body of a project tab', async (t) => {
  // Use the real editor entry point with a simulated document, workbench and lifecycle subscription.
  const mocks = new Map([
    ['@cauldron/shared', 'export const isAddress = () => false;'],
    ['../../../../../editor/web/everything-coming.ts', 'export const isWaiting = async () => false;'],
    ['../../../../../editor/web/editor-recovery.ts', 'export const canOpenEditor = async () => true;'],
    ['../../../../../editor/web/page.ts', 'export function openEditorPage() {}'],
    ['../../engine.ts', 'export const FOLDER = "test"; export function openEngine() {}'],
    ['../../proxy.ts', 'export function loadProxy() {} export function saveProxy() {} export function watchProxy() {}'],
    ['../../lifecycle-client.ts', `
      export function attachExtensionLifecycleOverlay(listener) { globalThis.window.notify = listener }
      export function subscribeLifecycleState() {}
      export function requestSuspend() {}
    `],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = mocks.get(specifier);
      if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(specifier, context);
    },
  });
  const tab = { notify(_state: object) {} };
  const alerts = new Set<HTMLElement>();
  const globals = {
    window: tab, top: tab, location: { hash: '' }, addEventListener() {},
    document: {
      body: { inert: true, append() { assert.fail('Project frame hides the body'); } },
      documentElement: { append(element: HTMLElement) { alerts.add(element); } },
      createElement() {
        return {
          setAttribute(name: string, value: string) { Reflect.set(this, name, value); },
          remove() { alerts.delete(this as unknown as HTMLElement); },
        };
      },
    },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    hooks.deregister();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  await import('../src/entrypoints/editor/main.ts');
  tab.notify({ phase: 'running', checkpointError: 'Could not save checkpoint.' });
  const [alert] = alerts;
  assert.equal(alert.id, 'cauldron-checkpoint-error');
  assert.equal(alert.role, 'alert');
  assert.equal(alert.textContent, 'Could not save checkpoint.');
  tab.notify({ phase: 'running', recoveryError: 'Editor recovery failed.' });
  assert.equal(alerts.size, 1);
  assert.equal(alert.textContent, 'Editor recovery failed.');
  tab.notify({ phase: 'running' });
  assert.equal(alerts.size, 0);
});
