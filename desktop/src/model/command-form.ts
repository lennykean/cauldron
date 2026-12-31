// Pure state machine for the inline Add/Edit command form in Cauldron Settings.
// Guards against duplicate submits and late replies to a cancelled, reopened or edited form.

import {
  resolveHarnessPreference,
  validateAgentCommandText,
  validateHarnessArguments,
} from '../../../editor/web/agent-preferences-model.ts';
import type {
  AgentPreferencesData, AgentPreferencesMutationData, HarnessAdapterInfo, SavedAgentCommandData,
} from '../protocol.ts';

export const SAVE_FAILED_MESSAGE = 'Save failed.';
const UNCONFIRMED = 'Save unconfirmed.';
const MISSING = 'Saved command not found.';
export const commandFields = ['installCommand', 'installArguments', 'mcpInstallCommand', 'command', 'arguments'] as const;
export type CommandField = typeof commandFields[number];
type Fields = Record<CommandField, string>;
type FormValues = Fields & { name: string };

function values({ name, command, arguments: args, installCommand, installArguments, mcpInstallCommand }: FormValues): FormValues {
  return { name, command, arguments: args, installCommand, installArguments, mcpInstallCommand };
}

export interface CommandRow extends SavedAgentCommandData {
  preset?: boolean;
  removed?: boolean;
  connectMcp?: boolean;
}

export function commandRows(prefs: AgentPreferencesData, adapters: readonly HarnessAdapterInfo[]): CommandRow[] {
  const presets = adapters.map(adapter => {
    const stored = prefs.harnesses[adapter.id];
    const pref = resolveHarnessPreference(adapter, stored);
    return {
      id: adapter.id, name: adapter.name, preset: true, removed: stored?.removed,
      enabled: pref.enabled, connectMcp: pref.connectMcp,
      command: stored?.command ?? adapter.command ?? adapter.id,
      arguments: stored?.arguments ?? adapter.arguments,
      installCommand: stored?.installCommand ?? adapter.installCommand,
      installArguments: stored?.installArguments ?? adapter.installArguments,
      ...(adapter.supportsMcp && { mcpInstallCommand: stored?.mcpInstallCommand ?? adapter.mcpInstallCommand }),
    };
  });
  return [...presets, ...prefs.commands];
}

export function toggleCommand(row: CommandRow, enabled: boolean): AgentPreferencesMutationData {
  return row.preset
    ? { kind: 'setHarness', id: row.id, patch: { enabled } }
    : { kind: 'updateCommand', id: row.id, enabled };
}

export function removeCommand(row: CommandRow): AgentPreferencesMutationData {
  return row.preset
    ? { kind: 'setHarness', id: row.id, patch: { removed: true, enabled: false } }
    : { kind: 'removeCommand', id: row.id };
}

export function restorePreset(id: string): AgentPreferencesMutationData {
  return { kind: 'setHarness', id, patch: { removed: false, enabled: true } };
}

type Commands = readonly Pick<CommandRow, 'id' | 'preset' | 'removed'>[];
type Outcome = ({ ok: true; savedCommandId?: string } | { ok: false; error: string }) & {
  preferences?: { commands: Commands; harnesses?: AgentPreferencesData['harnesses'] };
};

export interface CommandFormDraft extends FormValues {
  /** The fields displayed before the first edit, even across refreshes from another window. */
  original?: FormValues;
  submitted?: FormValues;
  sessionId: number;
  draftSeq: number;
  /** Where this form is mounted. An Add draft stays there after its first save. */
  mode: 'add' | 'edit' | 'preset';
  /** The exact saved row, including an earlier revision of this Add draft. */
  id?: string;
  blocked?: boolean;
  invalidField?: CommandField;
  submitting: boolean;
  error?: string;
}

export type BeginSubmitResult =
  | {
      ok: true;
      form: CommandFormDraft;
      sessionId: number;
      draftSeq: number;
      mutation: AgentPreferencesMutationData;
    }
  | { ok: false; reason: 'none' | 'pending' | 'invalid'; form: CommandFormDraft | undefined };

export interface FinishSubmitResult {
  form: CommandFormDraft | undefined;
  closed: boolean;
}

export function openCommandForm(
  sessionId: number,
  mode: CommandFormDraft['mode'],
  initial?: Partial<Fields> & { id?: string; name?: string },
): CommandFormDraft {
  return {
    sessionId,
    draftSeq: 0,
    mode,
    ...(initial?.id !== undefined ? { id: initial.id } : {}),
    name: initial?.name ?? '',
    command: initial?.command ?? '',
    arguments: initial?.arguments ?? '',
    installCommand: initial?.installCommand ?? '',
    installArguments: initial?.installArguments ?? '',
    mcpInstallCommand: initial?.mcpInstallCommand ?? '',
    submitting: false,
  };
}

// A saved command ID can coincide with an adapter ID.
function findRow<T extends Commands[number]>(rows: readonly T[], id: string, preset: boolean) {
  return rows.find(row => row.id === id && !!row.preset === preset && !row.removed);
}

/** Pending changes belong to this form until Save or an explicit Cancel. */
export function canSwitchCommandForm(form: CommandFormDraft | undefined, commands: readonly CommandRow[]): boolean {
  if (!form) return true;
  if (form.submitting || form.blocked) return false;
  const saved = form.id ? findRow(commands, form.id, form.mode === 'preset') : undefined;
  if (!saved && (form.id || form.mode !== 'add')) return false;
  return (saved?.name ?? '') === form.name && commandFields.every(key => (saved?.[key] ?? '') === form[key]);
}

export function switchCommandForm(
  current: CommandFormDraft | undefined,
  commands: readonly CommandRow[],
  sessionId: number,
  id?: string,
  preset = false,
): CommandFormDraft | undefined {
  if (!canSwitchCommandForm(current, commands)) return current;
  if (id === undefined) return openCommandForm(sessionId, 'add');
  const saved = findRow(commands, id, preset);
  return saved ? openCommandForm(sessionId, preset ? 'preset' : 'edit', saved) : current;
}

export function editCommandFormName(form: CommandFormDraft | undefined, name: string): CommandFormDraft | undefined {
  if (!form) return form;
  return { ...form, original: form.original ?? values(form), name, draftSeq: form.draftSeq + 1 };
}

export function editCommandFormCommand(
  form: CommandFormDraft | undefined,
  value: string,
  field: CommandField = 'command',
): CommandFormDraft | undefined {
  if (!form) return form;
  const keepError = form.blocked || (form.invalidField && form.invalidField !== field);
  return {
    ...form, original: form.original ?? values(form), [field]: value, draftSeq: form.draftSeq + 1,
    invalidField: keepError ? form.invalidField : undefined,
    error: keepError ? form.error : undefined,
  };
}

export function beginCommandFormSubmit(form: CommandFormDraft | undefined, latest?: Commands): BeginSubmitResult {
  if (!form) return { ok: false, reason: 'none', form: undefined };
  if (form.submitting) return { ok: false, reason: 'pending', form };
  if (form.blocked) return { ok: false, reason: 'invalid', form };
  const preset = form.mode === 'preset';
  const missing = form.id ? latest && !findRow(latest, form.id, preset) : form.mode !== 'add';
  if (missing) {
    return { ok: false, reason: 'invalid', form: { ...form, blocked: true, error: MISSING } };
  }

  // Parse independently. A legacy command line may already include quoted arguments.
  const fields: Fields = { command: '', arguments: '', installCommand: '', installArguments: '', mcpInstallCommand: '' };
  for (const key of commandFields) {
    const isLine = key === 'installCommand' || key === 'mcpInstallCommand';
    if (isLine && !form[key].trim()) continue;
    const checked = key === 'command' || isLine
      ? validateAgentCommandText(form[key])
      : validateHarnessArguments(form[key]);
    if (!checked.ok) {
      return { ok: false, reason: 'invalid', form: { ...form, invalidField: key, error: checked.error } };
    }
    fields[key] = 'command' in checked ? checked.command : checked.value;
  }

  // Patch only edited fields. Sending the whole form would overwrite changes made in
  // another window and turn inherited preset defaults into permanent overrides.
  const name = form.name.trim();
  let mutation: AgentPreferencesMutationData;
  if (form.id) {
    const patch: Partial<Fields> = {};
    for (const key of commandFields) {
      // A trailing space can be escaped. Only the command parser can normalize it.
      const original = form.original?.[key];
      if (key === 'mcpInstallCommand' && (!preset || !form.original)) continue;
      if (form[key] !== original && fields[key] !== original) patch[key] = fields[key];
    }
    mutation = preset
      ? { kind: 'setHarness', id: form.id, patch }
      : { kind: 'updateCommand', id: form.id, ...(name !== form.original?.name.trim() && { name }), ...patch };
  } else {
    mutation = {
      kind: 'addCommand', name: name || undefined, command: fields.command,
      ...(fields.arguments && { arguments: fields.arguments }),
      ...(fields.installCommand && { installCommand: fields.installCommand }),
      ...(fields.installArguments && { installArguments: fields.installArguments }),
    };
  }

  return {
    ok: true,
    form: { ...form, submitted: { name, ...fields }, submitting: true, error: undefined },
    sessionId: form.sessionId,
    draftSeq: form.draftSeq,
    mutation,
  };
}

export function finishCommandFormSubmit(
  current: CommandFormDraft | undefined,
  submittedSessionId: number,
  submittedDraftSeq: number,
  outcome: Outcome | undefined,
  latest?: Commands,
): FinishSubmitResult {
  // Ignore late replies for a form that was already closed, cancelled, or replaced by another form.
  if (!current || current.sessionId !== submittedSessionId) {
    return { form: current, closed: false };
  }

  // An uncertain first write may already exist. Never convert it into another Add.
  const keep = (error: string) => ({
    form: { ...current, submitting: false, blocked: true, error },
    closed: false,
  });
  if (!outcome) return keep(UNCONFIRMED);
  const preset = current.mode === 'preset';
  const id = outcome.ok && !preset ? outcome.savedCommandId : current.id;
  const saved = outcome.preferences;
  if (outcome.ok) {
    if (typeof id !== 'string' || !id.trim() || (current.id && id !== current.id) || !saved) return keep(UNCONFIRMED);
    if (preset ? !saved.harnesses?.[id] : !findRow(saved.commands, id, false)) return keep(UNCONFIRMED);
  }
  const rows = latest ?? (preset ? undefined : saved?.commands);
  if (id && ((rows && !findRow(rows, id, preset)) || (preset && saved?.harnesses?.[id]?.removed))) {
    return keep(MISSING);
  }
  if (outcome.ok) {
    if (current.draftSeq !== submittedDraftSeq) {
      // Typing during a save (including undo) is now relative to what just succeeded.
      const { submitted, ...draft } = current;
      return { form: { ...draft, id, original: submitted, submitting: false }, closed: false };
    }
    return { form: undefined, closed: true };
  }

  // Never overwrite a newer draft with a stale error.
  if (current.draftSeq !== submittedDraftSeq) {
    return { form: { ...current, submitting: false }, closed: false };
  }
  return {
    form: { ...current, submitting: false, error: outcome.error },
    closed: false,
  };
}
