// Pure data model, adapter metadata, validation, strict stored-payload parser, and mutation logic
// for per-environment Agent preferences.

import { splitCommand } from '../../extension/shared/src/run.ts';
import { ValidationError } from './validation-error.ts';

interface AgentCommandFields {
  /** May include arguments in older saved command lines. */
  command?: string;
  arguments?: string;
  /** An explicit empty string disables installation even when an adapter has a default. */
  installCommand?: string;
  installArguments?: string;
  /** A whole command line. Only presets have one. */
  mcpInstallCommand?: string;
}

export interface HarnessPreference extends AgentCommandFields {
  enabled: boolean;
  removed?: boolean;
  connectMcp?: boolean;
}

export interface SavedAgentCommand extends AgentCommandFields {
  id: string;
  name?: string;
  command: string;
  enabled: boolean;
}

export interface AgentPreferences {
  harnesses: Record<string, HarnessPreference>;
  commands: readonly SavedAgentCommand[];
}

export interface AgentPreferenceSource extends EventTarget {
  readonly current: AgentPreferences;
}

export interface HarnessAdapterMetadata extends AgentCommandFields {
  id: string;
  name: string;
  defaultEnabled: boolean;
  supportsArguments: boolean;
  supportsMcp: boolean;
  defaultConnectMcp?: boolean;
  icon?: 'claude';
  /** What it calls itself in the Program Status Protocol, if it speaks that. */
  statusName?: string;
  /** Environments can share its login: see core/crates/logins/src/programs.rs. */
  sharesLogin?: boolean;
  /** Set when it starts, unless the container has them itself. */
  variables?: Readonly<Record<string, string>>;
}

export interface VersionedAgentPreferences {
  version: number;
  preferences: AgentPreferences;
  epoch?: string;
  seq?: number;
}

export interface AgentPreferencesSnapshot extends VersionedAgentPreferences {
  epoch: string;
  seq: number;
  savedCommandId?: string;
}

export interface AgentPreferencesLoadResult extends VersionedAgentPreferences {
  error?: string;
}

export type AgentPreferencesMutation =
  | { kind: 'setHarness'; id: string; patch: Partial<HarnessPreference> }
  | ({ kind: 'addCommand'; name?: string; command: string } & AgentCommandFields)
  | ({ kind: 'updateCommand'; id: string; name?: string; enabled?: boolean } & AgentCommandFields)
  | { kind: 'removeCommand'; id: string };

/** Built-in harness adapters supported by the runtime (MCP default on for Claude Code only). */
export const DEFAULT_HARNESS_ADAPTERS: readonly HarnessAdapterMetadata[] = Object.freeze([
  Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    icon: 'claude',
    statusName: 'claude-code',
    sharesLogin: true,
    // Cauldron itself asks the person before its tools do something, where that is necessary.
    arguments: '--ide --allowedTools=mcp__cauldron',
    // As root, it refuses `--dangerously-skip-permissions` outside a sandbox, and a container is one.
    variables: Object.freeze({ IS_SANDBOX: '1' }),
    installCommand: 'bash',
    installArguments: "-c 'set -eo pipefail; curl -fsSL https://claude.ai/install.sh | bash'",
    mcpInstallCommand: 'claude mcp add --scope user cauldron -- /opt/cauldron/libexec/editor-mcp',
    defaultEnabled: true,
    supportsArguments: true,
    supportsMcp: true,
    defaultConnectMcp: true,
  }),
  Object.freeze({
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    // Otherwise all sessions share one server, whose MCP server has the variables of the first session.
    arguments: '--no-daemon',
    installCommand: 'npm',
    installArguments: 'install -g @openai/codex',
    mcpInstallCommand: 'codex mcp add cauldron -- /opt/cauldron/libexec/editor-mcp',
    defaultEnabled: true,
    supportsArguments: true,
    supportsMcp: true,
    defaultConnectMcp: false,
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    arguments: '--standalone',
    installCommand: 'npm',
    installArguments: 'install -g @opencode/cli',
    mcpInstallCommand: 'opencode mcp add cauldron --global -- /opt/cauldron/libexec/editor-mcp',
    defaultEnabled: true,
    supportsArguments: true,
    supportsMcp: true,
    defaultConnectMcp: false,
  }),
  Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    command: 'agy',
    arguments: '',
    installCommand: 'bash',
    installArguments: "-c 'set -eo pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash'",
    mcpInstallCommand: 'agy mcp add cauldron /opt/cauldron/libexec/editor-mcp',
    defaultEnabled: true,
    supportsArguments: true,
    supportsMcp: true,
    defaultConnectMcp: false,
  }),
]);

export const DEFAULT_AGENT_PREFERENCES: Readonly<AgentPreferences> = Object.freeze({
  harnesses: Object.freeze({}),
  commands: Object.freeze([]),
});

export type CommandValidation =
  | { ok: true; command: string; words: readonly string[] }
  | { ok: false; error: string };

function formatCommandSyntaxError(error: unknown, fallback: string): string {
  if (error instanceof Error && /does not end/i.test(error.message)) {
    return 'Unclosed quotation mark.';
  }
  return fallback;
}

// An odd number of backslashes quotes the first trailing space, just as in splitCommand.
function trimCommandField(text: string): string {
  const value = text.trimStart();
  const end = value.trimEnd().length;
  let backslashes = 0;
  while (value[end - backslashes - 1] === '\\') backslashes++;
  return value.slice(0, end + backslashes % 2);
}

/**
 * Split a saved command line and any additional arguments independently.
 * Rejects an empty executable (including quoted "" or '') while preserving valid empty arguments.
 */
export function validateAgentCommandText(command: string, args = ''): CommandValidation {
  if (typeof command !== 'string' || command.includes('\0')) return { ok: false, error: 'Invalid command.' };
  if (typeof args !== 'string' || args.includes('\0')) return { ok: false, error: 'Invalid arguments.' };
  const trimmed = trimCommandField(command);
  if (trimmed.length === 0) return { ok: false, error: 'Command required.' };
  try {
    const words = splitCommand(trimmed);
    if (words.length === 0 || words[0]!.length === 0) {
      return { ok: false, error: 'Command required.' };
    }
    return { ok: true, command: trimmed, words: args ? words.concat(splitCommand(args)) : words };
  } catch (error) {
    return { ok: false, error: formatCommandSyntaxError(error, 'Invalid command.') };
  }
}

/** Validates optional harness arguments using splitCommand when non-empty. */
export function validateHarnessArguments(args: string): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof args !== 'string' || args.includes('\0')) return { ok: false, error: 'Invalid arguments.' };
  const trimmed = trimCommandField(args);
  if (trimmed.length === 0) return { ok: true, value: '' };
  try {
    splitCommand(trimmed);
    return { ok: true, value: trimmed };
  } catch (error) {
    return { ok: false, error: formatCommandSyntaxError(error, 'Invalid arguments.') };
  }
}

const commandKeys = ['command', 'arguments', 'installCommand', 'installArguments', 'mcpInstallCommand'] as const;

// Parse each field independently. Keep the original quoting for editing and legacy command lines.
function readCommandFields(
  raw: Partial<Record<keyof AgentCommandFields, unknown>>,
  ErrorType?: new (message: string) => Error,
): AgentCommandFields {
  const fields: AgentCommandFields = {};
  for (const key of commandKeys) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      if (ErrorType) throw new ErrorType('Invalid command field.');
      continue;
    }
    if ((key === 'installCommand' || key === 'mcpInstallCommand') && !value.trim()) {
      fields[key] = '';
      continue;
    }
    const checked = key === 'command' || key === 'installCommand' || key === 'mcpInstallCommand'
      ? validateAgentCommandText(value)
      : validateHarnessArguments(value);
    if (checked.ok) fields[key] = 'command' in checked ? checked.command : checked.value;
    else if (ErrorType) throw new ErrorType(checked.error);
  }
  return fields;
}

export function resolveHarnessPreference(
  adapter: HarnessAdapterMetadata,
  stored?: HarnessPreference,
): HarnessPreference {
  const result: HarnessPreference = {
    enabled: !stored?.removed && (stored ? stored.enabled === true : adapter.defaultEnabled),
  };
  if (stored?.removed !== undefined) result.removed = stored.removed;
  for (const key of commandKeys) {
    if (key === 'arguments' && !adapter.supportsArguments) continue;
    if (key === 'mcpInstallCommand' && !adapter.supportsMcp) continue;
    const value = stored?.[key] ?? adapter[key];
    if (typeof value === 'string') result[key] = trimCommandField(value);
  }
  if (adapter.supportsMcp) {
    result.connectMcp =
      typeof stored?.connectMcp === 'boolean' ? stored.connectMcp : adapter.defaultConnectMcp === true;
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strict parser for persisted OPFS JSON payloads. Throws SyntaxError on any malformed-but-parseable
 * shape so an unrelated edit never silently defaults and overwrites saved commands.
 */
export function parseStoredAgentPreferences(input: unknown): AgentPreferences {
  if (!isPlainObject(input)) {
    throw new SyntaxError('Agent preferences payload must be an object');
  }

  const harnesses: Record<string, HarnessPreference> = {};
  if (!isPlainObject(input.harnesses)) {
    throw new SyntaxError('Missing or malformed harnesses field');
  }
  for (const [id, raw] of Object.entries(input.harnesses)) {
    if (id.trim().length === 0 || !isPlainObject(raw)) {
      throw new SyntaxError('Malformed harness entry');
    }
    if (typeof raw.enabled !== 'boolean') {
      throw new SyntaxError('Malformed harness enabled flag');
    }
    const pref: HarnessPreference = { enabled: raw.enabled, ...readCommandFields(raw, SyntaxError) };
    if (raw.removed !== undefined) {
      if (typeof raw.removed !== 'boolean') throw new SyntaxError('Malformed harness removed flag');
      pref.removed = raw.removed;
    }
    if (raw.connectMcp !== undefined) {
      if (typeof raw.connectMcp !== 'boolean') {
        throw new SyntaxError('Malformed harness connectMcp flag');
      }
      pref.connectMcp = raw.connectMcp;
    }
    harnesses[id] = pref;
  }

  const commands: SavedAgentCommand[] = [];
  const seenIds = new Set<string>();
  if (!Array.isArray(input.commands)) {
    throw new SyntaxError('Missing or malformed commands field');
  }
  for (const raw of input.commands) {
    if (!isPlainObject(raw)) {
      throw new SyntaxError('Malformed saved command entry');
    }
    if (typeof raw.id !== 'string' || raw.id.trim().length === 0 || seenIds.has(raw.id)) {
      throw new SyntaxError('Malformed or duplicate saved command id');
    }
    const fields = readCommandFields(raw, SyntaxError);
    if (!fields.command) throw new SyntaxError('Malformed saved command text');
    if (raw.name !== undefined && typeof raw.name !== 'string') {
      throw new SyntaxError('Malformed saved command name');
    }
    if (typeof raw.enabled !== 'boolean') {
      throw new SyntaxError('Malformed saved command enabled flag');
    }
    seenIds.add(raw.id);
    const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : undefined;
    commands.push({
      id: raw.id,
      ...(name !== undefined ? { name } : {}),
      ...fields,
      command: fields.command,
      enabled: raw.enabled,
    });
  }

  return { harnesses, commands };
}

export function normalizeAgentPreferences(input?: Partial<AgentPreferences> | null): AgentPreferences {
  if (!input || typeof input !== 'object') {
    return { harnesses: {}, commands: [] };
  }
  const harnesses: Record<string, HarnessPreference> = {};
  if (input.harnesses && typeof input.harnesses === 'object' && !Array.isArray(input.harnesses)) {
    for (const [id, raw] of Object.entries(input.harnesses)) {
      if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const pref: HarnessPreference = { enabled: raw.enabled === true, ...readCommandFields(raw) };
      if (typeof raw.removed === 'boolean') pref.removed = raw.removed;
      if (typeof raw.connectMcp === 'boolean') {
        pref.connectMcp = raw.connectMcp;
      }
      harnesses[id] = pref;
    }
  }

  const commands: SavedAgentCommand[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(input.commands)) {
    for (const raw of input.commands) {
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.id !== 'string' || raw.id.trim().length === 0 || seenIds.has(raw.id)) continue;
      const fields = readCommandFields(raw);
      if (!fields.command) continue;
      seenIds.add(raw.id);
      const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : undefined;
      commands.push({
        id: raw.id,
        ...(name !== undefined ? { name } : {}),
        ...fields,
        command: fields.command,
        enabled: raw.enabled !== false,
      });
    }
  }
  return { harnesses, commands };
}

export function cloneAgentPreferences(prefs: AgentPreferences): AgentPreferences {
  const harnesses: Record<string, HarnessPreference> = {};
  for (const [id, value] of Object.entries(prefs.harnesses)) {
    harnesses[id] = { ...value };
  }
  return {
    harnesses,
    commands: prefs.commands.map((c) => ({ ...c })),
  };
}

export function validateAgentPreferencesMutation(mutation: AgentPreferencesMutation): AgentCommandFields {
  if (mutation.kind !== 'addCommand' && (typeof mutation.id !== 'string' || !mutation.id.trim())) {
    throw new ValidationError('Invalid ID.');
  }
  switch (mutation.kind) {
    case 'removeCommand':
      return {};
    case 'setHarness': {
      const patch = mutation.patch;
      if (!isPlainObject(patch)) throw new ValidationError('Invalid harness settings.');
      for (const flag of [patch.enabled, patch.removed, patch.connectMcp]) {
        if (flag !== undefined && typeof flag !== 'boolean') throw new ValidationError('Invalid harness settings.');
      }
      return readCommandFields(patch, ValidationError);
    }
    case 'addCommand':
    case 'updateCommand': {
      if (mutation.name !== undefined && typeof mutation.name !== 'string') throw new ValidationError('Invalid name.');
      if (mutation.kind === 'updateCommand' && mutation.enabled !== undefined && typeof mutation.enabled !== 'boolean') {
        throw new ValidationError('Invalid command settings.');
      }
      const fields = readCommandFields(mutation, ValidationError);
      if (mutation.kind === 'addCommand' && !fields.command) throw new ValidationError('Command required.');
      return fields;
    }
    default:
      throw new ValidationError('Invalid agent settings.');
  }
}

export function applyAgentPreferencesMutation(
  current: AgentPreferences,
  mutation: AgentPreferencesMutation,
  adapters: readonly HarnessAdapterMetadata[] = DEFAULT_HARNESS_ADAPTERS,
  newId: () => string = () => crypto.randomUUID(),
): AgentPreferences {
  const fields = validateAgentPreferencesMutation(mutation);
  const next = cloneAgentPreferences(current);
  switch (mutation.kind) {
    case 'setHarness': {
      const { id, patch } = mutation;
      const adapter = adapters.find((a) => a.id === id);
      if (adapter && !adapter.supportsArguments && fields.arguments !== undefined) {
        throw new ValidationError('Arguments not supported.');
      }
      if (adapter && !adapter.supportsMcp && patch.connectMcp !== undefined) {
        throw new ValidationError('Cauldron MCP not supported.');
      }
      // Save overrides only. Unrelated edits must keep inheriting future adapter defaults.
      const existing = next.harnesses[id];
      const updated: HarnessPreference = {
        ...existing,
        ...fields,
        enabled: patch.enabled ?? existing?.enabled ?? adapter?.defaultEnabled ?? false,
      };
      if (patch.removed !== undefined) updated.removed = patch.removed;
      if (updated.removed) updated.enabled = false;
      if (patch.connectMcp !== undefined) updated.connectMcp = patch.connectMcp;
      next.harnesses[id] = updated;
      return next;
    }
    case 'addCommand': {
      const name = mutation.name?.trim();
      const created: SavedAgentCommand = {
        id: newId(),
        ...(name ? { name } : {}),
        ...fields,
        command: fields.command!,
        enabled: true,
      };
      return { harnesses: next.harnesses, commands: [...next.commands, created] };
    }
    case 'updateCommand': {
      const index = next.commands.findIndex((c) => c.id === mutation.id);
      if (index < 0) throw new ValidationError('Saved command not found.');
      const existing = next.commands[index]!;
      const updated = { ...existing, ...fields, enabled: mutation.enabled ?? existing.enabled };
      if (mutation.name !== undefined) {
        const name = mutation.name.trim();
        if (name) updated.name = name;
        else delete updated.name;
      }
      const commands = [...next.commands];
      commands[index] = updated;
      return { harnesses: next.harnesses, commands };
    }
    case 'removeCommand': {
      return {
        harnesses: next.harnesses,
        commands: next.commands.filter((c) => c.id !== mutation.id),
      };
    }
  }
}
