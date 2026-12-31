// One file per engine folder at the editor's OPFS root, outside the machine's data.
import type {
  EnvironmentSettingsAnswer,
  EnvironmentSettingsData,
  EnvironmentSettingsUpdateAnswer,
} from '../../desktop/src/protocol.ts';
import { createBroadcastVersionedNotifier, createOpfsVersionedBackend, formatStorageSaveError, ValidationError } from './opfs-versioned-store.ts';

export type EnvironmentSettings = EnvironmentSettingsData;
export type SettingsLoadResult = { settings: EnvironmentSettings; version: number; error?: string };

export interface EnvironmentSettingsBridge {
  read(): Promise<EnvironmentSettingsAnswer>;
  update(patch: unknown): Promise<EnvironmentSettingsUpdateAnswer>;
}

export const DEFAULT_ENVIRONMENT_SETTINGS: Readonly<EnvironmentSettingsData> = Object.freeze({
  automaticCheckpoints: false,
  checkpointIntervalMinutes: 5,
  resumeOnStartup: false,
});

const unreadable = 'Environment settings unreadable.';

export function parseSettings(raw: unknown): EnvironmentSettingsData {
  const { automaticCheckpoints, checkpointIntervalMinutes, resumeOnStartup } = raw as Partial<EnvironmentSettingsData>;
  if (typeof automaticCheckpoints !== 'boolean' || typeof resumeOnStartup !== 'boolean' ||
      typeof checkpointIntervalMinutes !== 'number' || !Number.isInteger(checkpointIntervalMinutes) ||
      checkpointIntervalMinutes < 1 || checkpointIntervalMinutes > 60) {
    throw new SyntaxError(unreadable);
  }
  return { automaticCheckpoints, checkpointIntervalMinutes, resumeOnStartup };
}

const changes = createBroadcastVersionedNotifier('cauldron-environment-settings', parseSettings);

// A delayed message might refer to a previous version or a replaced file. Re-read the saved settings.
export function watchEnvironmentSettings(folder: string, changed: () => void): () => void {
  return changes.subscribe((updated) => {
    if (updated === folder) changed();
  });
}

function applyPatch(current: EnvironmentSettingsData, patch: unknown): EnvironmentSettingsData {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
      Object.keys(patch).some((key) => !Object.hasOwn(DEFAULT_ENVIRONMENT_SETTINGS, key))) {
    throw new ValidationError('Invalid setting.');
  }
  try {
    return parseSettings({ ...current, ...patch });
  } catch {
    throw new ValidationError('Invalid setting.');
  }
}

export function environmentSettingsBackend() {
  return createOpfsVersionedBackend<EnvironmentSettingsData>({
    filePrefix: 'cauldron-environment-settings.',
    lockPrefix: 'cauldron-environment-settings-write',
    allowVersionOnly: true,
    defaultValue: () => ({ ...DEFAULT_ENVIRONMENT_SETTINGS }),
    clone: (settings) => ({ ...settings }),
    normalize: parseSettings,
    corruptMessage: unreadable,
  });
}

export function createEnvironmentSettingsBridge(folder: string, { fullCheckpoints = false } = {}): EnvironmentSettingsBridge {
  const saveEverything = folder === 'cauldron';
  const store = fullCheckpoints === true && environmentSettingsBackend();

  return {
    async read() {
      if (!store) return { saveEverything };
      try {
        const record = await store.read(folder);
        const settings = record?.data ?? { ...DEFAULT_ENVIRONMENT_SETTINGS };
        return { saveEverything, checkpoints: { settings, version: record?.version ?? 0 } };
      } catch {
        return { saveEverything, error: unreadable };
      }
    },
    async update(patch) {
      if (!store) return { ok: false, error: 'Checkpoints unavailable.' };
      try {
        const saved = await store.mutate(folder, (current) => applyPatch(current, patch));
        try {
          changes.post(folder, saved);
        } catch (error) {
          console.warn('Environment settings notification failed', error);
        }
        return { ok: true, version: saved.version, settings: saved.data };
      } catch (error) {
        return { ok: false, error: formatStorageSaveError(error) };
      }
    },
  };
}
