import { opfsAgentPreferencesBackend, parseStoredAgentPreferences, type AgentPreferences } from './agent-preferences.ts';
import { DEFAULT_ENVIRONMENT_SETTINGS, environmentSettingsBackend, parseSettings, type EnvironmentSettings } from './environment-settings.ts';
import { FOLDER } from './everything-messages.ts';

/** The two settings stores live beside the engine disk. Only the values travel, never local versions or recovery data. */
export interface BackupSettings {
  startup: EnvironmentSettings;
  agents: AgentPreferences;
}

async function readSettings<T>(name: string, store: { read(folder: string): Promise<T> }): Promise<T> {
  try {
    return await store.read(FOLDER);
  } catch (cause) {
    throw new Error(`Cannot back up ${name}. Reopen Cauldron and retry. If this continues, download important files separately before restoring an earlier backup. Restoring replaces local data.`, { cause });
  }
}

export async function backupSettings(): Promise<BackupSettings> {
  const startup = await readSettings('startup and checkpoint settings', environmentSettingsBackend());
  const agents = await readSettings('agent preferences', opfsAgentPreferencesBackend());
  return {
    startup: startup?.data ?? { ...DEFAULT_ENVIRONMENT_SETTINGS },
    agents: agents?.preferences ?? { commands: [], harnesses: {} },
  };
}

export function checkedSettings(settings: BackupSettings): BackupSettings {
  return { startup: parseSettings(settings.startup), agents: parseStoredAgentPreferences(settings.agents) };
}

/** Check both destinations before committing to replacement. A syntax error is recoverable:
 * the store saves the corrupt bytes separately when the restore writes the new value. */
export async function prepareSettingsRestore(settings: BackupSettings, resuming: boolean): Promise<() => Promise<void>> {
  const startup = environmentSettingsBackend();
  const agents = opfsAgentPreferencesBackend();
  const writeStartup = await needsWrite('startup and checkpoint settings', startup.read(FOLDER), settings.startup, resuming);
  const writeAgents = await needsWrite('agent preferences', agents.read(FOLDER), settings.agents, resuming);
  return async () => {
    if (writeStartup) await startup.mutate(FOLDER, () => settings.startup, { recover: true });
    if (writeAgents) await agents.mutate(FOLDER, () => settings.agents, { recover: true });
  };
}

async function needsWrite(
  name: string,
  reading: Promise<{ version: number; data?: unknown; preferences?: unknown } | undefined>,
  wanted: object,
  resuming: boolean,
): Promise<boolean> {
  try {
    const current = await reading;
    if (!current) return true;
    // A previous attempt can have used the last available version before it was interrupted.
    if (resuming && JSON.stringify(current.data ?? current.preferences) === JSON.stringify(wanted)) return false;
    if (current.version === Number.MAX_SAFE_INTEGER) throw new Error('The local version cannot advance.');
    return true;
  } catch (cause) {
    if (cause instanceof SyntaxError) return true;
    throw new Error(`Cannot replace ${name}. Repair the local settings store before retrying.`, { cause });
  }
}
