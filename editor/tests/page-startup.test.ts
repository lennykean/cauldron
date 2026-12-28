import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { EngineEvents, EngineLink } from '../web/engine.ts';
import type { SuspendedOverlayState } from '../web/suspend-overlay.ts';

// Exercise page.ts, Tab and the update responder with a stand-in workbench, project and browser.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@cauldron/api-client') {
      return next(new URL('../../extension/api-client/src/index.ts', import.meta.url).href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const module = (source: string) => ({ format: 'module' as const, source, shortCircuit: true });
    if (url.endsWith('.css')) return module('');
    if (url.endsWith('/extension/container-tools/page.ts')) return module(`
      export async function openContainerEditor(options) {
        await options.place;
        options.connect();
        void options.onToolsReady([], true);
        return globalThis.workbench;
      }
    `);
    if (url.endsWith('/extension/container-tools/place.ts')) return module(`
      export const FILES = 'files', addressOf = () => '?project=demo';
      export const wantedIn = () => ({ environment: 'demo' });
      export const findPlace = async () => ({ name: 'demo', isEnvironment: true });
      export const enterPlace = undefined, withLogin = undefined;
    `);
    if (url.endsWith('/extension/logins/src/index.ts')) return module(`
      export class OpenQuestions {}
      export function showLoginQuestions() {}
    `);
    return next(url, context);
  },
});
const { openEditorPage } = await import('../web/page.ts');
const { SuspendedOverlay } = await import('../web/suspend-overlay.ts');
hooks.deregister();

async function project(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let phase: SuspendedOverlayState['phase'] | undefined;
  t.mock.getter(SuspendedOverlay.prototype, 'phase', () => phase);
  t.mock.method(SuspendedOverlay.prototype, 'show', (state: SuspendedOverlayState, options?: { progressOnly?: boolean }) => {
    if (phase === 'suspending' && state.phase === 'resuming') assert.ok(options?.progressOnly);
    phase = state.phase;
  });
  t.mock.method(SuspendedOverlay.prototype, 'close', () => { phase = undefined; });
  const messages: string[] = [];
  const workbench = {
    window: { showInformationMessage: (text: string) => messages.push(text) },
    commands: { executeCommand: async (_id: string, ..._args: unknown[]): Promise<unknown> => [] },
  };
  const frame = Object.assign(new EventTarget(), { document: { title: 'demo' }, focus() {} });
  const document = {
    title: 'Cauldron', documentElement: { append() {} }, body: { inert: false },
    createElement: () => ({ contentWindow: frame, append() {}, remove() {}, classList: { toggle() {} } }),
    querySelector: (selector: string) => selector === 'meta[name="build"]' ? { content: 'test' }
      : selector === 'iframe.webview.ready' ? {} : null,
    getElementById: () => null, addEventListener() {}, removeEventListener() {},
  };
  const outer = { document, focus() {} };
  const channels = new Map<string, Channel>();
  class Channel {
    constructor(name: string) { channels.set(name, this); }
    onmessage?: (event: { data: { asks: string } }) => Promise<void>;
    reply?: { reason?: string };
    postMessage(reply: { reason?: string }) { this.reply = reply; }
    close() {}
  }
  const globals = {
    window: outer, parent: outer, document, workbench, addEventListener() {},
    location: new URL('https://example.invalid/?project=demo'),
    MutationObserver: class { observe() {} }, BroadcastChannel: Channel,
  };
  const previous = new Map([...Object.keys(globals), 'editor'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, globals);
  const events: EngineEvents[] = [];
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  const open = () => openEditorPage({
    windowSuspend: true,
    openEngine(event) { events.push(event); return { connect: () => port1 } as EngineLink; },
    about: () => ({ confirmClose: true }), useProxy() {},
  });
  await open();
  const running = { phase: 'running', message: 'Editor recovery failed.' } as const;
  events[0]!.onState!(running);
  Object.assign(globalThis, { window: frame });
  const opening = open();
  const update = channels.get('cauldron-update-work-test')!;
  const reloadReason = async () => {
    await update.onmessage!({ data: { asks: 'update' } });
    return update.reply?.reason;
  };
  const startingReason = await reloadReason();
  events[1]!.onState!(running);
  await opening;
  return { messages, events, workbench, reloadReason, startingReason, frame, covered: () => !!phase, phase: () => phase };
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test('a refused Suspend leaves the mounted project available without an engine change', async t => {
  const { covered, events: [parent] } = await project(t);
  parent.onState!({ phase: 'suspending' });
  assert.equal(covered(), true);
  parent.onState!({ phase: 'running' });
  assert.equal(covered(), false);
});

test('a replaced frame cannot hold Resume or release a later restart', async t => {
  const { covered, frame, events: [parent, child], workbench } = await project(t);
  const first = Promise.withResolvers<void>();
  workbench.commands.executeCommand = async () => first.promise;
  parent.onState!({ phase: 'suspended' });
  child.onNewEngine();
  parent.onState!({ phase: 'running' });
  await settle();
  parent.onState!({ phase: 'suspended' });
  parent.onState!({ phase: 'running' });
  first.resolve();
  await settle();
  assert.equal(covered(), true);
  frame.dispatchEvent(new Event('pagehide'));
  assert.equal(covered(), false);
  parent.onState!({ phase: 'suspended' });
  parent.onState!({ phase: 'running' });
  assert.equal(covered(), false);
});

for (const failure of ['rejected', 'unanswered']) {
  test(`Resume reports a provider restart failure once and releases the overlay (${failure})`, async t => {
    const { messages, covered, events: [parent, child], workbench } = await project(t);
    t.mock.method(console, 'error', () => {});
    workbench.commands.executeCommand = async () => { throw new Error('Restart failed'); };
    parent.onState!({ phase: 'suspended' });
    parent.onState!({ phase: 'running' });
    if (failure === 'rejected') child.onNewEngine();
    else t.mock.timers.tick(25_000);
    await settle();
    assert.equal(covered(), false);
    t.mock.timers.tick(25_000);
    assert.deepEqual(messages, ['Editor recovery failed.', 'Editor connection failed.']);
  });
}

for (const engineFirst of [false, true]) {
  test(`Resume keeps the direct project covered until its file provider returns (engine first ${engineFirst})`, async t => {
    const { covered, phase, messages, events: [parent, child], workbench, reloadReason } = await project(t);
    const provider = Promise.withResolvers<void>();
    const calls: unknown[][] = [];
    workbench.commands.executeCommand = async (id, ...args) => {
      if (id === '_editor.unsaved') return ['/demo/note.txt'];
      calls.push([id, ...args]);
      await provider.promise;
    };
    parent.onState!({ phase: 'suspending' });
    parent.onState!({ phase: 'suspended' });
    parent.onState!({ phase: 'resuming' });
    if (engineFirst) child.onNewEngine();
    parent.onState!({ phase: 'running' });
    await settle();
    assert.equal(covered(), true);
    if (!engineFirst) child.onNewEngine();
    child.onState!({ phase: 'running' });
    parent.onState!({ phase: 'running', generation: 2 });
    await settle();
    assert.equal(covered(), true);
    assert.deepEqual(calls, [['workbench.action.restartExtensionHost', 'file']]);
    parent.onState!({ phase: 'suspending' });
    parent.onState!({ phase: 'running', message: 'Could not save checkpoint.' });
    assert.equal(covered(), true, 'another tab’s refused Suspend cannot unblock the project');
    assert.equal(phase(), 'resuming');
    await settle();
    assert.equal(messages.at(-1), 'Could not save checkpoint.');
    assert.equal(await reloadReason(), 'note.txt is not saved');
    provider.resolve();
    await settle();
    assert.equal(covered(), false);
    assert.equal(await reloadReason(), 'note.txt is not saved');
  });
}

test('a direct project link reports startup recovery failure once in the first visible workbench', async (t) => {
  const { messages, events } = await project(t);
  assert.deepEqual(messages, ['Editor recovery failed.']);
  for (const event of events) event.onState!({ phase: 'running', message: 'Could not save checkpoint.' });
  await Promise.resolve();
  assert.deepEqual(messages, ['Editor recovery failed.', 'Could not save checkpoint.']);
});

test('a project still opening cannot confirm a clean editor for update reload', async (t) => {
  const { startingReason } = await project(t);
  assert.equal(startingReason, 'A window is busy');
});

test('failed or malformed unsaved-file checks block reload until the workbench confirms it is clean', async (t) => {
  const { workbench, reloadReason } = await project(t);
  workbench.commands.executeCommand = async () => { throw new Error('Working copies unavailable'); };
  assert.equal(await reloadReason(), 'A window is busy');
  workbench.commands.executeCommand = async () => ({});
  assert.equal(await reloadReason(), 'A window is busy');
  workbench.commands.executeCommand = async () => ['/work/Draft'];
  assert.equal(await reloadReason(), 'Draft is not saved');
  workbench.commands.executeCommand = async () => ['/work/Draft', 'untitled:Notes'];
  assert.equal(await reloadReason(), '2 files are not saved');
  workbench.commands.executeCommand = async () => [];
  assert.equal(await reloadReason(), undefined);
});
