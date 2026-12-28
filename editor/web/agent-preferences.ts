// Per-environment OPFS store for Agent harness preferences and saved commands.
// Built on top of VersionedStoreCore (opfs-versioned-store.ts) for write lock serialization,
// corrupt and malformed-but-parseable file protection (never silently wiping saved commands
// on an unrelated toggle), monotonic epoch+version+seq snapshots, and stale-read guards.

import {
  applyAgentPreferencesMutation,
  cloneAgentPreferences,
  DEFAULT_HARNESS_ADAPTERS,
  normalizeAgentPreferences,
  parseStoredAgentPreferences,
  validateAgentPreferencesMutation,
  type AgentPreferences,
  type AgentPreferencesLoadResult,
  type AgentPreferencesMutation,
  type AgentPreferencesSnapshot,
  type AgentPreferenceSource,
  type HarnessAdapterMetadata,
  type VersionedAgentPreferences,
} from './agent-preferences-model.ts';
import {
  createBroadcastVersionedNotifier,
  createOpfsVersionedBackend,
  VersionedStoreCore,
  type VersionedBackend,
  type VersionedNotifier,
  type VersionedRecord,
} from './opfs-versioned-store.ts';

export * from './agent-preferences-model.ts';

export interface AgentPreferencesBackend {
  read(folder: string): Promise<VersionedAgentPreferences | undefined>;
  mutate(
    folder: string,
    updater: (current: AgentPreferences) => AgentPreferences,
    options?: { recover?: boolean; minVersion?: number; expectedEpoch?: string },
  ): Promise<VersionedAgentPreferences>;
}

export interface AgentPreferencesNotifier {
  post(folder: string, record: VersionedAgentPreferences): void;
  subscribe(listener: (folder: string, record: VersionedAgentPreferences) => void): () => void;
}

const OPFS_FILE_PREFIX = 'cauldron-agent-preferences.';
const CHANNEL_NAME = 'cauldron-agent-preferences';
const LOCK_PREFIX = 'cauldron-agent-preferences-write';

function emptyPreferences(): AgentPreferences {
  return { harnesses: {}, commands: [] };
}

function toVersionedBackend(backend: AgentPreferencesBackend): VersionedBackend<AgentPreferences> {
  return {
    async read(folder) {
      const r = await backend.read(folder);
      return r ? { epoch: r.epoch ?? 'default', version: r.version, data: normalizeAgentPreferences(r.preferences) } : undefined;
    },
    async mutate(folder, updater, options) {
      const r = await backend.mutate(folder, updater, options);
      return { epoch: r.epoch ?? 'default', version: r.version, data: normalizeAgentPreferences(r.preferences) };
    },
  };
}

function toVersionedNotifier(notifier: AgentPreferencesNotifier): VersionedNotifier<AgentPreferences> {
  return {
    post(folder, record: VersionedRecord<AgentPreferences>) {
      notifier.post(folder, { epoch: record.epoch, version: record.version, preferences: record.data });
    },
    subscribe(listener) {
      return notifier.subscribe((folder, record) => {
        listener(folder, {
          epoch: record.epoch ?? 'default',
          version: record.version,
          data: normalizeAgentPreferences(record.preferences),
        });
      });
    },
  };
}

export function opfsAgentPreferencesBackend(): AgentPreferencesBackend {
  const shared = createOpfsVersionedBackend<AgentPreferences>({
    filePrefix: OPFS_FILE_PREFIX,
    lockPrefix: LOCK_PREFIX,
    defaultValue: emptyPreferences,
    normalize: (raw) => normalizeAgentPreferences(raw as Partial<AgentPreferences>),
    parseStored: parseStoredAgentPreferences,
    clone: cloneAgentPreferences,
    corruptMessage: 'Agent preferences unreadable.',
  });
  return {
    async read(folder) {
      const r = await shared.read(folder);
      return r ? { epoch: r.epoch, version: r.version, preferences: r.data } : undefined;
    },
    async mutate(folder, updater, options) {
      const r = await shared.mutate(folder, updater, options);
      return { epoch: r.epoch, version: r.version, preferences: r.data };
    },
  };
}

export function broadcastAgentPreferencesNotifier(channelName = CHANNEL_NAME): AgentPreferencesNotifier {
  const shared = createBroadcastVersionedNotifier<AgentPreferences>(
    channelName,
    (raw) => normalizeAgentPreferences(raw as Partial<AgentPreferences>),
  );
  return {
    post(folder, record) {
      shared.post(folder, { epoch: record.epoch ?? 'default', version: record.version, data: record.preferences });
    },
    subscribe(listener) {
      return shared.subscribe((folder, record) => {
        listener(folder, { epoch: record.epoch, version: record.version, preferences: record.data });
      });
    },
  };
}

export interface AgentPreferencesStoreOptions {
  backend?: AgentPreferencesBackend;
  notifier?: AgentPreferencesNotifier;
  adapters?: readonly HarnessAdapterMetadata[];
}

export class AgentPreferencesStore extends EventTarget implements AgentPreferenceSource {
  readonly folder: string;
  readonly adapters: readonly HarnessAdapterMetadata[];
  readonly #core: VersionedStoreCore<AgentPreferences>;

  constructor(folder: string, options: AgentPreferencesStoreOptions = {}) {
    super();
    this.folder = folder;
    this.adapters = options.adapters ?? DEFAULT_HARNESS_ADAPTERS;
    const backend = options.backend
      ? toVersionedBackend(options.backend)
      : createOpfsVersionedBackend<AgentPreferences>({
          filePrefix: OPFS_FILE_PREFIX,
          lockPrefix: LOCK_PREFIX,
          defaultValue: emptyPreferences,
          normalize: (raw) => normalizeAgentPreferences(raw as Partial<AgentPreferences>),
          parseStored: parseStoredAgentPreferences,
          clone: cloneAgentPreferences,
          corruptMessage: 'Agent preferences unreadable.',
        });
    const notifier = options.notifier
      ? toVersionedNotifier(options.notifier)
      : createBroadcastVersionedNotifier<AgentPreferences>(
          CHANNEL_NAME,
          (raw) => normalizeAgentPreferences(raw as Partial<AgentPreferences>),
        );
    this.#core = new VersionedStoreCore<AgentPreferences>({
      folder,
      backend,
      notifier,
      defaultValue: emptyPreferences,
      clone: cloneAgentPreferences,
      readErrorMessage: 'Agent preferences unreadable.',
      onChange: () => this.dispatchEvent(new Event('change')),
    });
  }

  get current(): AgentPreferences {
    return this.#core.current;
  }

  /** Authoritative in-memory snapshot across local writes, reads, cross-tab notices, and epoch transitions. */
  snapshot(): AgentPreferencesSnapshot {
    const snap = this.#core.snapshot();
    return {
      epoch: snap.epoch,
      version: snap.version,
      seq: snap.seq,
      preferences: snap.data,
    };
  }

  async loadSafe(): Promise<AgentPreferencesLoadResult> {
    const res = await this.#core.loadSafe();
    return {
      epoch: res.epoch,
      version: res.version,
      seq: res.seq,
      preferences: res.data,
      ...(res.error ? { error: res.error } : {}),
    };
  }

  async mutateVersioned(
    mutation: AgentPreferencesMutation,
    options?: { recover?: boolean },
  ): Promise<AgentPreferencesSnapshot> {
    validateAgentPreferencesMutation(mutation);

    const createdId = mutation.kind === 'addCommand' ? crypto.randomUUID() : undefined;
    const saved = await this.#core.mutate(
      (current) =>
        applyAgentPreferencesMutation(
          current,
          mutation,
          this.adapters,
          createdId ? () => createdId : undefined,
        ),
      options,
    );
    const savedCommandId =
      mutation.kind === 'addCommand'
        ? createdId
        : mutation.kind === 'updateCommand'
          ? mutation.id
          : undefined;
    return {
      epoch: saved.epoch,
      version: saved.version,
      seq: saved.seq,
      preferences: saved.data,
      ...(savedCommandId !== undefined ? { savedCommandId } : {}),
    };
  }

  dispose(): void {
    this.#core.dispose();
  }
}
