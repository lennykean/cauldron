import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('Everything retries an unconfirmed Stop before loading actions and reports a recovered warning', async (t) => {
  // Simulate the browser endpoint, status elements and the import that enables backup actions.
  const events: string[] = [];
  const warning = 'Cauldron stopped with errors.';
  const host = {
    reply: { ok: false, warning: undefined as string | undefined },
    loaded() { events.push('loaded'); },
  };
  const mocks = new Map([
    ['wxt/browser', 'export const browser = { runtime: { sendMessage: async () => globalThis.stopHost.reply } };'],
    ['../../../../../editor/web/everything.css', ''],
    ['../../../../../editor/web/everything.ts', 'globalThis.stopHost.loaded();'],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = mocks.get(specifier);
      if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(specifier, context);
    },
  });
  const elements: HTMLElement[] = [];
  const globals = {
    stopHost: host,
    location: { hash: '#stop', pathname: '/everything.html', reload: () => events.push('retry') },
    history: { replaceState: () => events.push('confirmed') },
    document: {
      createElement(tagName: string) {
        const element = { tagName, setAttribute() {}, append() {} } as unknown as HTMLElement;
        elements.push(element);
        return element;
      },
      body: { append() { events.push('blocked'); } },
      getElementById() { return { before(element: HTMLElement) { events.push(element.textContent!); } }; },
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  t.after(() => {
    hooks.deregister();
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, globals);

  const entry = new URL('../src/entrypoints/everything/main.ts', import.meta.url);
  await import(entry.href);
  assert.deepEqual(events, ['blocked']);
  assert.equal(elements.find((element) => element.tagName === 'p')?.textContent, 'Stop unconfirmed.');
  const retry = elements.find((element) => element.tagName === 'button')!;
  Reflect.apply(retry.onclick!, retry, []);

  host.reply = { ok: true, warning };
  entry.search = '?retry';
  await import(entry.href);
  assert.deepEqual(events, ['blocked', 'retry', 'confirmed', 'loaded', warning]);
});
