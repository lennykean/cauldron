import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import type { NetworkState, Refusal } from '@cauldron/api-client';
import type { DockerStore } from '@cauldron/shared';
import type * as vscode from 'vscode';
import { whyNotOpen } from '../../../machine/src/not-open.ts';

const editor = `
  export const window = {}, commands = {}, StatusBarAlignment = { Left: 1 };
  export const Disposable = { from: (...parts) => ({ dispose() { parts.forEach(part => part.dispose()); } }) };
  export class ThemeColor { constructor(id) { this.id = id; } }
`;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'vscode') return { url: 'data:text/javascript,' + encodeURIComponent(editor), shortCircuit: true };
    if (name === '@cauldron/api-client') return { url: new URL('../../api-client/src/index.ts', import.meta.url).href, shortCircuit: true };
    return next(name, context);
  },
});
const api = await import('vscode');
const { Bridge } = await import('../src/bridge.ts');
hooks.deregister();

const connected: NetworkState['bridge'] = { status: 'on', message: 'Connected', own: false, problem: null, url: null };
const problem = (protocol: Refusal['protocol'], why: 'inUse' | 'forbidden' = 'inUse'): Refusal => ({
  container: 'first-id', host: 'localhost', reason: 'portInUse', port: 54441, protocol, blocked: null, time: Date.now(),
  message: whyNotOpen(54441, why, protocol), advice: 'Publish another port.',
});

function watch(t: TestContext) {
  const warnings: string[][] = [];
  const item = { show() {}, dispose() {} } as vscode.StatusBarItem;
  const disposable = () => ({ dispose() {} });
  Object.assign(api.window, {
    createStatusBarItem: () => item,
    onDidChangeWindowState: disposable,
    showWarningMessage: (...args: string[]) => { warnings.push(args); },
  });
  Object.assign(api.commands, { registerCommand: disposable, executeCommand() {} });
  let name = 'harbor-web';
  let update: (() => void) | undefined;
  const store = {
    getSnapshot: () => ({ containers: [{ Id: 'first-id', Names: ['/' + name] }] }),
    subscribe(listener: () => void) { update = listener; return () => { update = undefined; }; },
  } as unknown as DockerStore;
  let events!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { events = controller; } });
  const listener = new Bridge({
    store, memory: { update: async () => {} } as unknown as vscode.Memento, show() {}, refresh() {},
    connection: { request: async () => ({ status: 200, headers: {}, body }) },
  });
  t.after(() => { listener.dispose(); events.close(); });
  const send = async (refused: Refusal[], bridge: NetworkState['bridge'] = connected) => {
    const state: NetworkState = { origin: null, own: false, bridge, refused, ports: [] };
    events.enqueue(new TextEncoder().encode(JSON.stringify(state) + '\n'));
    await settle();
  };
  return { item, warnings, send, rename(next: string) { name = next; update?.(); } };
}

test('the status item follows current TCP and UDP failures without sending a toast', async (t) => {
  const { item, warnings, send, rename } = watch(t);
  await send([]);
  const tcp = problem('tcp');
  const udp = problem('udp', 'forbidden');
  await send([tcp]);
  assert.deepEqual(warnings, []);
  assert.equal(item.text, '$(warning) cauldron-bridge · 54441/tcp');
  assert.equal(item.command, 'cauldron.showBridge');
  assert.equal(item.backgroundColor?.id, 'statusBarItem.warningBackground');
  assert.match(String(item.tooltip), /harbor-web.*TCP/);
  assert.ok(String(item.tooltip).includes(tcp.message));
  assert.ok(item.accessibilityInformation?.label.includes(String(item.tooltip)));
  assert.equal(String(item.tooltip).match(/54441/g)?.length, 1);
  assert.ok(!String(item.tooltip).includes(tcp.advice));

  await send([tcp, { ...tcp, protocol: undefined }, udp]);
  assert.equal(item.text, '$(warning) cauldron-bridge · 2 ports');
  assert.equal(String(item.tooltip).match(/54441/g)?.length, 2);
  await send([udp]);
  assert.equal(item.text, '$(warning) cauldron-bridge · 54441/udp');
  assert.ok(String(item.tooltip).includes(udp.message));
  assert.doesNotMatch(String(item.tooltip), /tcp|another program/i);
  rename('web');
  assert.match(String(item.tooltip), /^web\b/);
  assert.doesNotMatch(item.accessibilityInformation!.label, /harbor-web/);
  await send([{ ...udp, container: 'replacement-id' }]);
  assert.match(String(item.tooltip), /^replacement-.*54441\/udp/);
  assert.doesNotMatch(String(item.tooltip), /web/);

  await send([]);
  assert.equal(item.text, '$(plug) cauldron-bridge');
  assert.equal(item.tooltip, 'Connected');
  assert.equal(item.accessibilityInformation, undefined);
  assert.equal(item.backgroundColor, undefined);
  assert.deepEqual(warnings, []);
});

test('old port failures do not displace the bridge state or other refusal buttons', async (t) => {
  const { item, warnings, send } = watch(t);
  const old = { ...problem(undefined), time: 1 };
  await send([old]);
  assert.equal(item.text, '$(warning) cauldron-bridge · 54441/tcp');
  await send([old], null);
  assert.equal(item.text, '$(debug-disconnect) cauldron-bridge off');
  assert.equal(item.accessibilityInformation, undefined);
  assert.equal(item.backgroundColor, undefined);
  const other: Refusal = { ...old, time: Date.now(), reason: 'otherProject', project: 'shop', message: 'Blocked.', advice: 'Allow access.' };
  await send([old, other], { ...connected, status: 'off', problem: 'wrongToken', message: 'Wrong token.' });
  assert.equal(item.tooltip, 'Wrong token.');
  await send([old, other], null);
  assert.deepEqual(warnings, [['harbor-web: Blocked. Allow access.', 'Access…']]);
});
