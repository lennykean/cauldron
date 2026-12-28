import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  AgentPreferencesStore,
  type AgentPreferencesBackend,
  type AgentPreferencesNotifier,
  type VersionedAgentPreferences,
} from '../web/agent-preferences.ts';
import { createAgentPreferencesBridge } from '../web/agent-preferences-bridge.ts';

// Ignore CSS side-effect imports pulled transitively by logins/src when executing page.ts in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return nextLoad(url, context);
  },
});

function memoryNotifier(): AgentPreferencesNotifier {
  const listeners = new Set<(folder: string, record: VersionedAgentPreferences) => void>();
  return {
    post(folder, record) {
      for (const listener of listeners) listener(folder, structuredClone(record));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

test('bridge exposes the store adapter defaults on reads and validation failures', async t => {
  const adapters = [{
    id: 'local', name: 'Local', command: 'tool', arguments: '--mode "a b"',
    installCommand: '', installArguments: '', defaultEnabled: false, supportsArguments: true, supportsMcp: false,
  }];
  let writes = 0;
  const store = new AgentPreferencesStore('demo', {
    adapters,
    notifier: memoryNotifier(),
    backend: {
      async read() { return undefined; },
      async mutate() { writes++; throw new Error('Unexpected write'); },
    },
  });
  t.after(() => store.dispose());
  const bridge = createAgentPreferencesBridge(store);
  assert.deepEqual((await bridge.read()).adapters, adapters);
  const refused = await bridge.update({ kind: 'setHarness', id: 'local', patch: { installCommand: '""' } });
  assert.ok(!refused.ok);
  assert.equal(refused.error, 'Command required.');
  assert.deepEqual(refused.adapters, adapters);
  assert.equal(writes, 0);
});

test('GREEN 2a: production bridge write-failure fallback after cross-epoch recovery returns epoch-1 v1 with monotonic seq, never stale epoch-0 v3', async () => {
  let stored: VersionedAgentPreferences = {
    epoch: 'epoch-0',
    version: 3,
    preferences: {
      harnesses: { claude: { enabled: true } },
      commands: [{ id: 'old-cmd', name: 'Old', command: 'node old.mjs', enabled: true }],
    },
  };
  let failWrite = false;
  const notifier = memoryNotifier();
  const backend: AgentPreferencesBackend = {
    async read() {
      return structuredClone(stored);
    },
    async mutate(_folder, updater, opts) {
      if (failWrite) throw new Error('disk write failed');
      const nextEpoch = opts?.recover ? 'epoch-1' : stored.epoch;
      const nextVersion = opts?.recover ? Math.max(0, opts.minVersion ?? 0) + 1 : stored.version + 1;
      stored = {
        epoch: nextEpoch,
        version: nextVersion,
        preferences: updater(structuredClone(stored.preferences)),
      };
      return structuredClone(stored);
    },
  };

  const storeA = new AgentPreferencesStore('cauldron', { backend, notifier });
  const storeB = new AgentPreferencesStore('cauldron', { backend, notifier });
  const bridgeA = createAgentPreferencesBridge(storeA);

  const initial = await bridgeA.read();
  assert.equal(initial.epoch, 'epoch-0');
  assert.equal(initial.version, 3);
  const seqBefore = initial.seq!;

  // Fresh Tab B recovers to epoch-1 v1 (claude enabled = false).
  await storeB.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { enabled: false } }, { recover: true });
  await new Promise((r) => setTimeout(r, 20));

  // Tab A attempts a write that fails -> bridge fallback MUST return epoch-1 v1, never stale epoch-0 v3.
  failWrite = true;
  const failed = await bridgeA.update({ kind: 'setHarness', id: 'codex', patch: { enabled: false } });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'Save failed.');
  assert.equal(failed.epoch, 'epoch-1');
  assert.equal(failed.version, 1);
  assert.ok(failed.seq! > seqBefore, 'monotonic seq must advance across epoch transition');
  assert.equal(failed.preferences.harnesses.claude?.enabled, false);

  storeA.dispose();
  storeB.dispose();
});

test('GREEN 2b: production bridge write-failure fallback after cross-tab v2 write AND transient read failure preserves newer v2 state', async () => {
  let stored: VersionedAgentPreferences = {
    epoch: 'epoch-0',
    version: 1,
    preferences: { harnesses: { claude: { enabled: true } }, commands: [] },
  };
  let failReadA = false;
  let failWriteA = false;
  const notifier = memoryNotifier();

  const backendB: AgentPreferencesBackend = {
    async read() {
      return structuredClone(stored);
    },
    async mutate(_folder, updater) {
      stored = {
        epoch: stored.epoch,
        version: stored.version + 1,
        preferences: updater(structuredClone(stored.preferences)),
      };
      return structuredClone(stored);
    },
  };
  const backendA: AgentPreferencesBackend = {
    async read(folder) {
      if (failReadA) throw new Error('transient OPFS read failure');
      return await backendB.read(folder);
    },
    async mutate(folder, updater, opts) {
      if (failWriteA) throw new Error('disk write failed');
      return await backendB.mutate(folder, updater, opts);
    },
  };

  const storeA = new AgentPreferencesStore('cauldron', { backend: backendA, notifier });
  const storeB = new AgentPreferencesStore('cauldron', { backend: backendB, notifier });
  const bridgeA = createAgentPreferencesBridge(storeA);

  assert.equal((await bridgeA.read()).version, 1);

  // Tab B adds a saved command (v2) and notifies Tab A via cross-tab notifier.
  const v2 = await storeB.mutateVersioned({ kind: 'addCommand', name: 'Cross-Tab Bot', command: 'node bot.mjs' });
  assert.equal(v2.version, 2);
  const savedId = v2.preferences.commands[0]!.id;

  // Now Tab A fails BOTH write and fallback read -> bridge MUST still return v2 from storeA.snapshot()!
  failWriteA = true;
  failReadA = true;
  const failed = await bridgeA.update({ kind: 'setHarness', id: 'claude', patch: { enabled: false } });
  assert.equal(failed.ok, false);
  assert.equal(failed.version, 2);
  assert.equal(failed.preferences.commands[0]?.id, savedId);
  assert.equal(failed.preferences.commands[0]?.name, 'Cross-Tab Bot');

  storeA.dispose();
  storeB.dispose();
});

test('two windows adding commands with duplicate display names each receive their own exact savedCommandId', async () => {
  let stored: VersionedAgentPreferences = {
    epoch: 'epoch-0',
    version: 1,
    preferences: { harnesses: {}, commands: [] },
  };
  const silentNotifier = memoryNotifier();
  const sharedBackend: AgentPreferencesBackend = {
    async read() {
      return structuredClone(stored);
    },
    async mutate(_folder, updater) {
      stored = {
        epoch: stored.epoch,
        version: stored.version + 1,
        preferences: updater(structuredClone(stored.preferences)),
      };
      return structuredClone(stored);
    },
  };

  const storeA = new AgentPreferencesStore('cauldron', { backend: sharedBackend, notifier: silentNotifier });
  const storeB = new AgentPreferencesStore('cauldron', { backend: sharedBackend, notifier: silentNotifier });
  const bridgeA = createAgentPreferencesBridge(storeA);
  const bridgeB = createAgentPreferencesBridge(storeB);

  await bridgeA.read();
  await bridgeB.read();

  // Window B saves "Bot" just before Window A saves its own "Bot" (duplicate display name).
  const resB = await bridgeB.update({ kind: 'addCommand', name: 'Bot', command: 'node bot-b.mjs' });
  assert.equal(resB.ok, true);
  if (!resB.ok) return;
  const idB = resB.savedCommandId;
  assert.ok(idB);
  assert.equal(resB.preferences.commands.find((c) => c.id === idB)?.command, 'node bot-b.mjs');

  const resA = await bridgeA.update({ kind: 'addCommand', name: 'Bot', command: 'node bot-a.mjs' });
  assert.equal(resA.ok, true);
  if (!resA.ok) return;
  const idA = resA.savedCommandId;
  assert.ok(idA);
  assert.notEqual(idA, idB, 'Window A must receive its own savedCommandId, never Window B');
  assert.equal(resA.preferences.commands.find((c) => c.id === idA)?.command, 'node bot-a.mjs');
  assert.equal(resA.preferences.commands.length, 2);

  storeA.dispose();
  storeB.dispose();
});

test('delayed or unavailable preference store never blocks construction or openContainerEditor startup', async () => {
  // Never-resolving backend: constructing store + bridge is synchronous and non-blocking.
  const hangingBackend: AgentPreferencesBackend = {
    read: () => new Promise(() => {}),
    mutate: () => new Promise(() => {}),
  };
  const store = new AgentPreferencesStore('cauldron', { backend: hangingBackend, notifier: memoryNotifier() });
  const bridge = createAgentPreferencesBridge(store);
  assert.deepEqual(store.current, { harnesses: {}, commands: [] });
  assert.equal(typeof bridge.read, 'function');
  assert.equal(typeof bridge.update, 'function');
  store.dispose();

  // Rejecting backend: bridge.read() never throws and returns defaults + error message.
  const rejectingBackend: AgentPreferencesBackend = {
    async read() {
      throw new Error('storage unavailable');
    },
    async mutate() {
      throw new Error('storage unavailable');
    },
  };
  const unavailableStore = new AgentPreferencesStore('cauldron', { backend: rejectingBackend, notifier: memoryNotifier() });
  const unavailableBridge = createAgentPreferencesBridge(unavailableStore);
  const res = await unavailableBridge.read();
  assert.equal(res.error, 'Agent preferences unreadable.');
  assert.deepEqual(res.preferences, { harnesses: {}, commands: [] });
  unavailableStore.dispose();

  // Real caller proof: invoke openContainerEditor with a never-resolving preference backend
  // and verify agents + terminals Promises resolve immediately without awaiting preferences.
  const { openContainerEditor } = await import('../../extension/container-tools/page.ts');
  const editorDir = mkdtempSync(join(tmpdir(), 'cauldron-open-editor-caller-'));
  const prevLocation = (globalThis as { location?: unknown }).location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:0' },
  });
  try {
    writeFileSync(
      join(editorDir, 'open-editor.js'),
      `export async function openEditor(options) {
        const agents = await options.agents;
        const terminals = await options.terminals;
        const readCmd = options.commands.find((c) => c.id === '_cauldron.readAgentPreferences');
        const updateCmd = options.commands.find((c) => c.id === '_cauldron.updateAgentPreferences');
        globalThis.__openEditorObserved = {
          hasAgents: Boolean(agents),
          hasTerminals: Boolean(terminals),
          hasReadCmd: Boolean(readCmd),
          hasUpdateCmd: Boolean(updateCmd),
          readCmd,
        };
        return {
          commands: { executeCommand: async () => undefined },
          window: { showInformationMessage: async () => undefined },
        };
      }\n`,
      'utf8',
    );
    const hangingStore = new AgentPreferencesStore('cauldron', { backend: hangingBackend, notifier: memoryNotifier() });
    const hangingBridge = createAgentPreferencesBridge(hangingStore);
    try {
      await openContainerEditor({
        editor: `${pathToFileURL(editorDir).href}/`,
        extensions: 'http://127.0.0.1:0/extensions/',
        place: Promise.resolve({
          name: 'demo',
          container: 'cid-1',
          containerName: 'demo-app',
          folder: '/workspace',
          home: '/root',
          isEnvironment: true,
          isOff: false,
        }),
        about: () => ({ confirmClose: false, previewHome: null }),
        usesProxy: false,
        clients: () =>
          ({
            cauldron: { terminals: { follow: () => new Promise(() => {}) } },
            gone: new AbortController().signal,
          }) as never,
        look: () => new Promise(() => {}),
        enter: () => new Promise(() => {}),
        go: () => {},
        connect: () => ({}) as never,
        useProxy: () => {},
        agentPreferences: hangingStore,
        agentPreferencesBridge: hangingBridge,
      });
      const observed = (globalThis as { __openEditorObserved?: { hasAgents: boolean; hasTerminals: boolean; hasReadCmd: boolean; hasUpdateCmd: boolean } }).__openEditorObserved;
      assert.equal(observed?.hasAgents, true, 'Agents must resolve immediately even when preference storage hangs');
      assert.equal(observed?.hasTerminals, true, 'Terminals must resolve immediately even when preference storage hangs');
      assert.equal(observed?.hasReadCmd, true);
      assert.equal(observed?.hasUpdateCmd, true);
    } finally {
      delete (globalThis as { __openEditorObserved?: unknown }).__openEditorObserved;
      hangingStore.dispose();
    }
  } finally {
    if (prevLocation !== undefined) Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
    else delete (globalThis as { location?: unknown }).location;
    rmSync(editorDir, { recursive: true, force: true });
  }
});
