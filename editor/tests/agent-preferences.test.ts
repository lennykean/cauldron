import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentPreferencesStore,
  applyAgentPreferencesMutation,
  opfsAgentPreferencesBackend,
  type AgentPreferencesBackend,
  type AgentPreferencesNotifier,
  type VersionedAgentPreferences,
} from '../web/agent-preferences.ts';
import { CorruptStoreError } from '../web/opfs-versioned-store.ts';
import { createAgentPreferencesBridge } from '../web/agent-preferences-bridge.ts';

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

function fakeOpfsDirectory(initialFiles: Record<string, string | Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([k, v]) => [k, v instanceof Uint8Array ? new Uint8Array(v) : new TextEncoder().encode(v)]),
  );
  const dir = {
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!opts?.create) throw new DOMException('Not found', 'NotFoundError');
        files.set(name, new Uint8Array());
      }
      return {
        async getFile() {
          const bytes = files.get(name) ?? new Uint8Array();
          return {
            arrayBuffer: async () => bytes.slice().buffer,
            text: async () => new TextDecoder('utf-8').decode(bytes),
          };
        },
        async createWritable() {
          let buf = new Uint8Array();
          return {
            async write(chunk: unknown) {
              const part = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
              const merged = new Uint8Array(buf.length + part.length);
              merged.set(buf, 0);
              merged.set(part, buf.length);
              buf = merged;
            },
            async close() {
              files.set(name, buf);
            },
            async abort() {},
          };
        },
      };
    },
  };
  return { dir, files };
}

async function withFakeOpfs<T>(
  initialFiles: Record<string, string | Uint8Array>,
  fn: (files: Map<string, Uint8Array>) => Promise<T>,
): Promise<T> {
  const { dir, files } = fakeOpfsDirectory(initialFiles);
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { getDirectory: async () => dir } },
  });
  try {
    return await fn(files);
  } finally {
    if (prevDescriptor) Object.defineProperty(globalThis, 'navigator', prevDescriptor);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

test('GREEN 1: malformed, truncated, or missing-field OPFS files refuse unrelated toggle without writing .corrupt, and preserve exact bytes on explicit recovery', async () => {
  const cases: Array<string | Uint8Array> = [
    '',
    '   \n\t ',
    '{}',
    JSON.stringify({ epoch: 'epoch-0', version: 1, harnesses: {} }),
    JSON.stringify({
      epoch: 'epoch-0',
      version: 2,
      harnesses: { claude: { enabled: true } },
      commands: { corrupted: 'saved-bot-entry' },
    }),
    JSON.stringify({
      epoch: 'epoch-0',
      version: 2,
      harnesses: { claude: { enabled: true } },
      commands: [{ id: 'c1', command: 'node "unclosed', enabled: true }],
    }),
    JSON.stringify({
      epoch: 'epoch-0',
      version: 3,
      harnesses: { agy: { enabled: false, removed: true, installArguments: '"unclosed' } },
      commands: [{ id: 'c1', command: 'node "old bot.mjs"', enabled: true }],
    }),
    JSON.stringify({
      epoch: 'epoch-0',
      version: 3,
      harnesses: {},
      commands: [{ id: 'c1', command: 'agent', enabled: false, installCommand: false }],
    }),
    new Uint8Array([0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64]),
  ];

  for (const rawMalformed of cases) {
    const expectedBytes = rawMalformed instanceof Uint8Array ? rawMalformed : new TextEncoder().encode(rawMalformed);
    await withFakeOpfs({ 'cauldron-agent-preferences.cauldron.json': rawMalformed }, async (files) => {
      const store = new AgentPreferencesStore('cauldron', { notifier: memoryNotifier() });
      const loaded = await store.loadSafe();
      assert.equal(loaded.error, 'Agent preferences unreadable.');

      await assert.rejects(
        () => store.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { connectMcp: false } }),
        (err: unknown) => err instanceof CorruptStoreError && err.message === 'Agent preferences unreadable.',
      );
      assert.equal(files.has('cauldron-agent-preferences.cauldron.corrupt'), false, 'refusal must not write .corrupt');
      assert.deepEqual(files.get('cauldron-agent-preferences.cauldron.json'), expectedBytes, 'original bytes intact on refusal');

      const backend = opfsAgentPreferencesBackend();
      await assert.rejects(
        () =>
          backend.mutate('cauldron', (cur) =>
            applyAgentPreferencesMutation(cur, { kind: 'setHarness', id: 'codex', patch: { enabled: false } }),
          ),
        CorruptStoreError,
      );
      assert.equal(files.has('cauldron-agent-preferences.cauldron.corrupt'), false);

      // Explicit recovery saves exact raw bytes to .corrupt, and a second recovery preserves .corrupt and writes .corrupt.2.
      await store.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { enabled: true } }, { recover: true });
      assert.deepEqual(files.get('cauldron-agent-preferences.cauldron.corrupt'), expectedBytes);

      const secondBad = new Uint8Array([0x80, 0x81, 0x7b, 0x32]);
      files.set('cauldron-agent-preferences.cauldron.json', secondBad);
      await store.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { enabled: false } }, { recover: true });
      assert.deepEqual(files.get('cauldron-agent-preferences.cauldron.corrupt'), expectedBytes);
      assert.deepEqual(files.get('cauldron-agent-preferences.cauldron.corrupt.2'), secondBad);
      store.dispose();
    });
  }
});

test('bridge persists separate command fields, removal and disabled states per environment', async t => {
  await withFakeOpfs({}, async files => {
    const notifier = memoryNotifier();
    function open(folder: string) {
      const store = new AgentPreferencesStore(folder, { notifier });
      t.after(() => store.dispose());
      return createAgentPreferencesBridge(store);
    }
    const bridge = open('alpha');
    const other = open('beta');
    const observer = open('alpha');
    const fields = {
      command: '"/tools/local agent"',
      arguments: '--project "a b" ""',
      installCommand: 'packages',
      installArguments: "add 'local agent'",
    };
    assert.ok((await bridge.update({ kind: 'setHarness', id: 'agy', patch: fields })).ok);
    const added = await bridge.update({ kind: 'addCommand', ...fields });
    assert.ok(added.ok && added.savedCommandId);
    const id = added.savedCommandId;
    const disabled = await bridge.update({ kind: 'updateCommand', id, enabled: false, installCommand: '' });
    assert.ok(disabled.ok);
    const removed = await bridge.update({ kind: 'setHarness', id: 'agy', patch: { enabled: false, removed: true } });
    assert.ok(removed.ok);
    const expected = {
      harnesses: { agy: { ...fields, enabled: false, removed: true } },
      commands: [{ ...fields, id, enabled: false, installCommand: '' }],
    };
    assert.deepEqual(removed.preferences, expected);
    assert.deepEqual((await observer.read()).preferences, expected);
    assert.deepEqual((await open('alpha').read()).preferences, expected);
    assert.deepEqual((await other.read()).preferences, { harnesses: {}, commands: [] });
    const before = structuredClone(files);
    const refused = await bridge.update({ kind: 'updateCommand', id, installArguments: '"unfinished' });
    assert.ok(!refused.ok);
    assert.equal(refused.error, 'Unclosed quotation mark.');
    assert.deepEqual(refused.preferences, expected);
    assert.deepEqual(files, before);
    const restored = await bridge.update({ kind: 'setHarness', id: 'agy', patch: { enabled: true, removed: false } });
    assert.ok(restored.ok);
    assert.deepEqual((await open('alpha').read()).preferences.harnesses.agy, { ...fields, enabled: true, removed: false });
  });
});

test('saved command survives when a second window toggles an unrelated option during concurrent stale reads', async () => {
  await withFakeOpfs({}, async (files) => {
    const notifier = memoryNotifier();
    const realBackend = opfsAgentPreferencesBackend();

    let holdWindowBRead = false;
    let releaseWindowBRead!: () => void;
    const windowBBackend: AgentPreferencesBackend = {
      async read(folder) {
        const snapshot = await realBackend.read(folder);
        if (holdWindowBRead) {
          holdWindowBRead = false;
          await new Promise<void>((resolve) => {
            releaseWindowBRead = resolve;
          });
        }
        return snapshot;
      },
      mutate: (folder, updater, opts) => realBackend.mutate(folder, updater, opts),
    };

    const windowA = new AgentPreferencesStore('cauldron', { backend: realBackend, notifier });
    const windowB = new AgentPreferencesStore('cauldron', { backend: windowBBackend, notifier });

    await windowA.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { arguments: '--v1' } });
    assert.equal((await windowB.loadSafe()).version, 1);

    holdWindowBRead = true;
    const staleReadPromise = windowB.loadSafe();

    const v2 = await windowA.mutateVersioned({ kind: 'addCommand', name: 'Local Bot', command: 'node bot.mjs' });
    assert.equal(v2.version, 2);
    const savedId = v2.preferences.commands[0]!.id;

    const v3 = await windowB.mutateVersioned({ kind: 'setHarness', id: 'codex', patch: { connectMcp: true } });
    assert.equal(v3.version, 3);
    assert.equal(v3.preferences.harnesses.codex?.connectMcp, true);
    assert.equal(v3.preferences.commands.length, 1);
    assert.equal(v3.preferences.commands[0]?.id, savedId);

    releaseWindowBRead();
    const settledRead = await staleReadPromise;
    assert.equal(settledRead.version, 3);
    assert.equal(settledRead.preferences.commands.length, 1);
    assert.equal(settledRead.preferences.commands[0]?.id, savedId);
    assert.equal(windowA.current.commands[0]?.id, savedId);
    assert.equal(windowA.current.harnesses.codex?.connectMcp, true);
    assert.equal(windowB.current.commands[0]?.id, savedId);

    const onDisk = JSON.parse(new TextDecoder().decode(files.get('cauldron-agent-preferences.cauldron.json')!));
    assert.equal(onDisk.version, 3);
    assert.equal(onDisk.harnesses.codex.connectMcp, true);
    assert.equal(onDisk.commands.length, 1);
    assert.equal(onDisk.commands[0].id, savedId);

    windowA.dispose();
    windowB.dispose();
  });
});

test('unavailable preference backend surfaces Agent preferences unreadable. in loadSafe without throwing and preserves defaults', async () => {
  const unavailableBackend: AgentPreferencesBackend = {
    async read() {
      throw new Error('OPFS is unavailable');
    },
    async mutate() {
      throw new Error('OPFS is unavailable');
    },
  };
  const store = new AgentPreferencesStore('cauldron', { backend: unavailableBackend, notifier: memoryNotifier() });
  const loaded = await store.loadSafe();
  assert.equal(loaded.version, 0);
  assert.deepEqual(loaded.preferences, { harnesses: {}, commands: [] });
  assert.equal(loaded.error, 'Agent preferences unreadable.');
  assert.deepEqual(store.current, { harnesses: {}, commands: [] });
  store.dispose();
});
