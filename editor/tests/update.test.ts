import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { CauldronClient, DockerClient } from '../../extension/api-client/src/index.ts';
import type { Tab } from '../web/tab.ts';
import { watchForUpdate } from '../web/update.ts';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A newer build is available. */
async function offer(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let notice: Element | undefined;
  class Element {
    tag: string;
    children: Element[] = [];
    textContent = '';
    disabled = false;
    onclick?: () => void;
    constructor(tag: string) { this.tag = tag; }
    get isConnected() { return this === notice || !!notice?.children.includes(this); }
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    querySelector(tag: string) { return this.children.find((element) => element.tag === tag); }
    remove() { if (notice === this) notice = undefined; }
  }
  const window = new EventTarget();
  const globals = {
    window, addEventListener: window.addEventListener.bind(window), BroadcastChannel: undefined,
    location: { pathname: '/' },
    fetch: async () => ({ ok: true, text: async () => '<meta name="build" content="new">' }),
    document: {
      visibilityState: 'visible', addEventListener() {},
      querySelector: (selector: string) => selector === 'meta[name="build"]' ? { content: 'old' } : null,
      createElement: (tag: string) => new Element(tag),
      body: { append(element: Element) { notice = element; } },
    },
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, globals);
  const state = { fails: false, reloadFails: false, reloads: 0 };
  const docker = {
    events: async () => [],
    containers: {
      list: async () => [{ Id: 'web', State: 'running', Labels: { 'cauldron.environment': 'shop' } }],
      top: async () => {
        if (state.fails) throw new Error('Process lookup failed');
        return { Titles: ['PID', 'PPID', 'TTY', 'CMD'], Processes: [] };
      },
    },
  } as unknown as DockerClient;
  const cauldron = { busy: async () => ({}), terminals: { list: async () => [] } } as unknown as CauldronClient;
  const gone = new AbortController().signal;
  const watcher = watchForUpdate({
    tab: Object.assign(new EventTarget(), { shows: () => true }) as unknown as Tab,
    clients: () => ({ docker, cauldron, gone }),
    hasEngine: () => true, isElsewhere: () => false,
    reload: async () => {
      if (state.reloadFails) throw new Error('Load failed');
      state.reloads++;
    },
  });
  window.dispatchEvent(new Event('focus'));
  await settle();
  const button = () => notice?.querySelector('button');
  assert.equal(button()?.textContent, 'Reload');
  return { state, watcher, button, words: () => notice?.querySelector('span')?.textContent };
}

test('Reload explains an unavailable process check and retries before offering the action again', async (t) => {
  const { state, button, words } = await offer(t);
  state.fails = true;
  button()!.onclick!();
  await settle();
  assert.equal(state.reloads, 0);
  assert.match(words()!, /Process lookup failed/);
  assert.equal(button(), undefined);
  state.fails = false;
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(button()?.disabled, false);
  assert.equal(state.reloads, 0);
  button()!.onclick!();
  await settle();
  assert.equal(state.reloads, 1);
});

test('an unavailable background process check hides Reload until the next successful poll', async (t) => {
  const { state, watcher, button } = await offer(t);
  state.fails = true;
  watcher.refresh();
  await settle();
  assert.equal(button(), undefined);
  state.fails = false;
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(button()?.disabled, false);
  assert.equal(state.reloads, 0);
});

test('a rejected reload also allows another attempt', async (t) => {
  const { state, button, words } = await offer(t);
  state.reloadFails = true;
  button()!.onclick!();
  await settle();
  assert.match(words()!, /Load failed/);
  state.reloadFails = false;
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(button()?.disabled, false);
  button()!.onclick!();
  await settle();
  assert.equal(state.reloads, 1);
});
