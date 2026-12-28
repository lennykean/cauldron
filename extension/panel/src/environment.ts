// The editor, offscreen host and service worker share one origin and one settings file.
import { createEnvironmentSettingsBridge, DEFAULT_ENVIRONMENT_SETTINGS } from '../../../editor/web/environment-settings.ts';

export const FOLDER = 'cauldron';
export const LIFECYCLE_CHANNEL = `cauldron-extension-lifecycle:${FOLDER}`;
export const RESTORE_BUSY = 'Backup or restore in progress.';
export const RESTORE_UNAVAILABLE = 'Restore status unavailable.';
export const RESTORE_NEEDS_EDITOR = 'Restore pending in editor.';
const settings = createEnvironmentSettingsBridge(FOLDER, { fullCheckpoints: true });

export interface SettingsLoadResult {
  version: number;
  settings: typeof DEFAULT_ENVIRONMENT_SETTINGS;
  error?: string;
}

export async function loadSettings(): Promise<SettingsLoadResult> {
  const result = await settings.read();
  return result.checkpoints ?? {
    version: 0,
    settings: DEFAULT_ENVIRONMENT_SETTINGS,
    error: result.error ?? 'Environment settings unreadable.',
  };
}
