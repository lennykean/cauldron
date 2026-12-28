import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentPreferencesStore,
  type AgentPreferencesBackend,
  type AgentPreferencesNotifier,
  type VersionedAgentPreferences,
} from '../../../editor/web/agent-preferences.ts';
import { createAgentPreferencesBridge } from '../../../editor/web/agent-preferences-bridge.ts';
import {
  classifyAgentSnapshot,
  createSnapshotSyncState,
  resolveSnapshotSync,
  shouldApplyAgentSnapshot,
  type AgentSnapshotCursor,
} from './agent-snapshot.ts';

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

test('GREEN 3: AgentsSection snapshot cursor accepts real bridge epoch-1 v1 recovery after epoch-0 v3 and rejects stale lower seq', async () => {
  let stored: VersionedAgentPreferences = {
    epoch: 'epoch-0',
    version: 3,
    preferences: { harnesses: { claude: { enabled: true } }, commands: [] },
  };
  const notifier = memoryNotifier();
  const backend: AgentPreferencesBackend = {
    async read() {
      return structuredClone(stored);
    },
    async mutate(_folder, updater, opts) {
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

  let cursor: AgentSnapshotCursor | undefined;
  const apply = (snap: { version: number; seq?: number; epoch?: string }) => {
    const incoming: AgentSnapshotCursor = { version: snap.version, seq: snap.seq, epoch: snap.epoch };
    if (classifyAgentSnapshot(cursor, incoming) !== 'apply') return false;
    cursor = incoming;
    return true;
  };

  const snap0 = await bridgeA.read();
  assert.equal(apply(snap0), true);
  assert.equal(cursor?.version, 3);
  assert.equal(cursor?.epoch, 'epoch-0');

  await storeB.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { enabled: false } }, { recover: true });
  await new Promise((r) => setTimeout(r, 20));

  const snapRecovered = await bridgeA.read();
  assert.equal(snapRecovered.epoch, 'epoch-1');
  assert.equal(snapRecovered.version, 1);
  assert.equal(apply(snapRecovered), true, 'Recovered epoch-1 v1 with higher seq must be accepted after epoch-0 v3');
  assert.equal(cursor?.version, 1);
  assert.equal(cursor?.epoch, 'epoch-1');

  assert.equal(apply(snap0), false, 'Stale older snapshot with lower seq must be rejected');
  assert.equal(cursor?.version, 1);

  storeA.dispose();
  storeB.dispose();
});

test('ambiguous epoch mismatch or missing seq triggers authoritative reread instead of blind apply', () => {
  assert.equal(classifyAgentSnapshot({ version: 1, epoch: 'epoch-1' }, { version: 4, epoch: 'epoch-0' }), 'reread');
  assert.equal(shouldApplyAgentSnapshot({ version: 1, epoch: 'epoch-1' }, { version: 4, epoch: 'epoch-0' }), false);
  assert.equal(classifyAgentSnapshot({ version: 2, seq: 3, epoch: 'epoch-1' }, { version: 3, epoch: 'epoch-1' }), 'reread');
  assert.equal(classifyAgentSnapshot({ version: 2, epoch: 'epoch-1' }, { version: 3, epoch: 'epoch-1' }), 'apply');
  assert.equal(classifyAgentSnapshot({ version: 3, epoch: 'epoch-1' }, { version: 2, epoch: 'epoch-1' }), 'ignore');

  // Bounded reread guard: repeated ambiguous snapshots trigger at most 1 reread (never loop),
  // and reset once a clean ordered snapshot applies.
  let sync = createSnapshotSyncState();
  sync = resolveSnapshotSync(sync, { version: 2, seq: 3, epoch: 'epoch-1' }).nextState;
  let rereads = 0;
  for (let i = 0; i < 5; i++) {
    const step = resolveSnapshotSync(sync, { version: 4, epoch: 'epoch-0' });
    sync = step.nextState;
    if (step.decision === 'reread') rereads++;
  }
  assert.equal(rereads, 1, 'repeated ambiguous snapshots must trigger at most 1 authoritative reread');

  const recovered = resolveSnapshotSync(sync, { version: 3, seq: 4, epoch: 'epoch-1' });
  assert.equal(recovered.decision, 'apply');
  assert.equal(recovered.nextState.rereadRequested, false);
});
