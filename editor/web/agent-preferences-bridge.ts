// Non-blocking Settings bridge between the editor page and AgentPreferencesStore.
// Delegates all epoch, version, seq, and cross-tab ordering directly to AgentPreferencesStore
// so write-failure fallbacks never revert behind newer cross-tab writes or epoch recoveries.

import type {
  AgentPreferencesAnswer,
  AgentPreferencesMutationData,
  AgentPreferencesUpdateAnswer,
  HarnessAdapterInfo,
} from '../../desktop/src/protocol.ts';
import type { AgentPreferencesStore } from './agent-preferences.ts';
import { formatStorageSaveError } from './opfs-versioned-store.ts';

export interface AgentPreferencesBridge {
  read(): Promise<AgentPreferencesAnswer>;
  update(mutation: AgentPreferencesMutationData): Promise<AgentPreferencesUpdateAnswer>;
}

export function createAgentPreferencesBridge(
  store: AgentPreferencesStore,
  adapters: readonly HarnessAdapterInfo[] = store.adapters,
): AgentPreferencesBridge {
  return {
    async read(): Promise<AgentPreferencesAnswer> {
      const loaded = await store.loadSafe();
      return {
        version: loaded.version,
        ...(loaded.seq !== undefined ? { seq: loaded.seq } : {}),
        ...(loaded.epoch !== undefined ? { epoch: loaded.epoch } : {}),
        preferences: loaded.preferences,
        adapters,
        ...(loaded.error ? { error: loaded.error } : {}),
      };
    },
    async update(mutation: AgentPreferencesMutationData): Promise<AgentPreferencesUpdateAnswer> {
      try {
        const saved = await store.mutateVersioned(mutation);
        return {
          ok: true,
          version: saved.version,
          seq: saved.seq,
          epoch: saved.epoch,
          ...(saved.savedCommandId !== undefined ? { savedCommandId: saved.savedCommandId } : {}),
          preferences: saved.preferences,
          adapters,
        };
      } catch (error) {
        const loaded = await store.loadSafe();
        const latest = loaded.error ? store.snapshot() : loaded;
        return {
          ok: false,
          version: latest.version,
          ...(latest.seq !== undefined ? { seq: latest.seq } : {}),
          ...(latest.epoch !== undefined ? { epoch: latest.epoch } : {}),
          preferences: latest.preferences,
          adapters,
          error: formatStorageSaveError(error),
        };
      }
    },
  };
}
