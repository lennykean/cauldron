import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { LIFECYCLE_CHANNEL } from '../src/environment.ts';

test('the panel opens the recovery page without starting the engine, then follows the restored state', { timeout: 5000 }, async (t) => {
  // Use the real lifecycle subscription and dialog handlers with stand-ins for Chrome, the DOM and the Suspend overlay.
  const channel = new BroadcastChannel(LIFECYCLE_CHANNEL);
  const calls: string[] = [];
  const url = 'chrome-extension://test/everything.html';
  const contexts: { documentUrl: string; tabId: number; windowId: number }[] = [];
  let refuseTab = true;
  const browser = {
    runtime: {
      async sendMessage({ type }: { type: string }) {
        calls.push(type);
        return { ok: true, owner: 'worker', revision: 1, phase: 'restore-pending' };
      },
      async getContexts() { return contexts; },
    },
    tabs: {
      async create({ url }: { url: string }) {
        if (refuseTab) throw new Error('Tab unavailable');
        calls.push(url);
        contexts.push({ documentUrl: url, tabId: 4, windowId: 8 });
      },
      async update(id: number, { active }: { active: boolean }) { if (active) calls.push('tab ' + id); },
    },
    windows: { async update(id: number, { focused }: { focused: boolean }) { if (focused) calls.push('window ' + id); } },
  };
  const mocks = new Map([
    ['wxt/browser', 'export const browser = globalThis.testBrowser;'],
    ['../../../editor/web/suspend-overlay.ts', 'export class SuspendedOverlay { close() {} }'],
    ['./engine.ts', 'export function reconcile() { throw new Error("Unexpected reconcile"); }'],
    ['./lifecycle.css', ''],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = mocks.get(specifier);
      if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(specifier, context);
    },
  });
  let dialog: { open: boolean; children: HTMLElement[] } | undefined;
  const globals = {
    testBrowser: browser,
    location: { href: 'chrome-extension://test/sidepanel.html' },
    document: {
      createElement() {
        return {
          open: false, children: [] as HTMLElement[],
          setAttribute() {}, addEventListener() {}, showModal() { this.open = true; },
          append(...children: HTMLElement[]) { this.children.push(...children); },
          close() { this.open = false; }, remove() { dialog = undefined; },
        };
      },
      documentElement: { append(element: typeof dialog) { dialog = element; } },
    },
  };
  Object.assign(globalThis, globals);
  let dispose: (() => void) | undefined;
  t.after(() => {
    dispose?.();
    hooks.deregister();
    channel.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const { attachExtensionLifecycleOverlay } = await import('../src/lifecycle-client.ts');
  const received = Promise.withResolvers<void>();
  const cleared = Promise.withResolvers<void>();
  dispose = attachExtensionLifecycleOverlay(({ phase }) => {
    if (phase === 'stopped') cleared.resolve();
    received.resolve();
  }, () => []);
  await received.promise;
  assert.ok(dialog?.open);
  const [title, button] = dialog.children;
  assert.equal(title.textContent, 'Restore pending');
  assert.equal(button.textContent, 'Continue Restore');
  const click = () => Reflect.apply(button.onclick!, button, []);
  await click();
  assert.equal(title.textContent, 'Restore page unavailable.');
  assert.equal((button as HTMLButtonElement).disabled, false);
  refuseTab = false;
  await click();
  assert.equal(title.textContent, 'Restore pending');
  await click();
  assert.deepEqual(calls, ['cauldron:get-state', url, 'tab 4', 'window 8']);
  channel.postMessage({ type: 'cauldron:lifecycle-state', snapshot: { owner: 'worker', revision: 2, phase: 'stopped', explicitlyStopped: true } });
  await cleared.promise;
  assert.ok(dialog?.open);
  assert.equal(dialog.children[1].textContent, 'Start');
});
