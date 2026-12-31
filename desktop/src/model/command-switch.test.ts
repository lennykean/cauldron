import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginCommandFormSubmit, canSwitchCommandForm, editCommandFormCommand, editCommandFormName,
  finishCommandFormSubmit, openCommandForm, switchCommandForm, type CommandFormDraft,
  commandRows, removeCommand, restorePreset, toggleCommand,
} from './command-form.ts';

const one = { id: 'one', name: 'Grove', command: 'orchard', enabled: true };
const two = { ...one, id: 'two' };
const rows = [one, two];

function protectedDraft(form: CommandFormDraft, latest = rows) {
  assert(!canSwitchCommandForm(form, latest));
  for (const target of [undefined, one.id, two.id]) {
    assert.equal(switchCommandForm(form, latest, 2, target), form);
  }
}

test('clean Add and Edit allow switching and resolve the current target by ID', () => {
  const empty = switchCommandForm(undefined, rows, 1);
  assert(empty && empty.mode === 'add');
  const updated = { ...two, name: 'Fern' };
  const edit = switchCommandForm(empty, [one, updated], 2, two.id);
  assert(edit && edit.mode === 'edit' && edit.name === updated.name && edit.id === two.id);
  assert.equal(switchCommandForm(empty, rows, 2, 'missing'), empty);
  const clean = switchCommandForm(edit, [updated, one], 3);
  assert(clean && clean.sessionId === 3 && clean.mode === 'add' && !clean.id);
});

test('dirty Add and Edit resist stale clicks until the original fields are restored', () => {
  for (const form of [openCommandForm(1, 'add'), openCommandForm(1, 'edit', one)]) {
    const name = editCommandFormName(form, 'Fern')!;
    protectedDraft(name);
    const command = editCommandFormCommand(name, 'fern')!;
    protectedDraft(command);
    const undo = editCommandFormName(command, form.name)!;
    protectedDraft(undo);
    const original = editCommandFormCommand(undo, form.command)!;
    assert(canSwitchCommandForm(original, rows));
    assert.notEqual(switchCommandForm(original, rows, 2, two.id), original);
  }
});

test('pending Add cleared to the initial empty fields stays dirty after Save', () => {
  const started = beginCommandFormSubmit(openCommandForm(1, 'add', {name: one.name, command: one.command}));
  assert(started.ok);
  const empty = editCommandFormCommand(editCommandFormName(started.form, ''), '')!;
  protectedDraft(empty);
  const result = finishCommandFormSubmit(empty, 1, started.draftSeq,
    { ok: true, savedCommandId: one.id, preferences: {commands: rows} });
  assert(result.form && result.form.mode === 'add' && result.form.id === one.id);
  protectedDraft(result.form);
  const restored = editCommandFormCommand(editCommandFormName(result.form, one.name), one.command)!;
  assert(canSwitchCommandForm(restored, rows));
  protectedDraft(restored, [two]);
  protectedDraft(restored, [two, {...one, name: 'Park'}]);
  assert(canSwitchCommandForm(restored, [two, {...one, enabled: false}]));
});

test('undo during a pending update compares with the latest accepted version of that exact ID', () => {
  const changed = editCommandFormCommand(openCommandForm(1, 'edit', one), 'orchard west')!;
  const started = beginCommandFormSubmit(changed);
  assert(started.ok);
  const undo = editCommandFormCommand(started.form, one.command)!;
  protectedDraft(undo);
  const saved = [{...one, command: changed.command}, two];
  const result = finishCommandFormSubmit(undo, 1, started.draftSeq,
    {ok: true, savedCommandId: one.id, preferences: {commands:saved}});
  assert(result.form);
  protectedDraft(result.form, saved);
  const restored = editCommandFormCommand(result.form, changed.command)!;
  assert(canSwitchCommandForm(restored, saved));
});

test('blocked draft survives field edits and replacement attempts until deliberate cancellation', () => {
  const started = beginCommandFormSubmit(openCommandForm(1, 'edit', one));
  assert(started.ok);
  const blocked = finishCommandFormSubmit(started.form, 1, 0, undefined).form;
  assert(blocked && blocked.error === 'Save unconfirmed.' && !blocked.invalidField);
  protectedDraft(blocked);
  protectedDraft(editCommandFormName(blocked, 'Fern')!);
  assert(!beginCommandFormSubmit(blocked).ok);
  // Cancel and form Escape explicitly clear the form in the caller.
  const next = switchCommandForm(undefined, rows, 2, two.id);
  assert(next && next.id === two.id);
  assert.equal(finishCommandFormSubmit(next, 1, 0, undefined).form, next);
});

test('only invalid Command text marks that field invalid', () => {
  const invalid = beginCommandFormSubmit(openCommandForm(1, 'add'));
  assert(!invalid.ok && invalid.form?.invalidField === 'command');
  const corrected = editCommandFormCommand(invalid.form, one.command)!;
  assert(!corrected.invalidField);
  const started = beginCommandFormSubmit(corrected);
  assert(started.ok);
  const refused = finishCommandFormSubmit(started.form, 1, corrected.draftSeq, {ok: false, error:'Save failed.'});
  assert(refused.form && !refused.form.invalidField && !refused.form.blocked);
  assert(beginCommandFormSubmit(refused.form).ok);
});

const adapter = {
  id: 'one', name: 'Preset', defaultEnabled: true, supportsMcp: true, defaultConnectMcp: true,
  supportsArguments: true, command: 'grove', arguments: 'north',
  installCommand: 'prepare', installArguments: '"two words"',
};
const defaults = commandRows({ harnesses: {}, commands: rows }, [adapter]);

test('preset defaults, blank overrides and MCP stay local to each preference snapshot', () => {
  const override = {
    enabled: false, connectMcp: false, command: 'other', arguments: '', installCommand: '', installArguments: '',
  };
  const [changed] = commandRows({ harnesses: { one: override }, commands: [] }, [adapter]);
  assert(changed);
  for (const key of Object.keys(override) as (keyof typeof override)[]) assert.equal(changed[key], override[key]);
  const [preset] = defaults;
  assert(preset?.enabled && preset.connectMcp && preset.preset);
  assert.equal(preset.command, 'grove');
  assert.equal(preset.arguments, 'north');
  assert.equal(preset.installCommand, 'prepare');
  assert.equal(preset.installArguments, '"two words"');
  const [plain] = commandRows({ harnesses: {}, commands: [] }, [{ ...adapter, command: undefined, supportsMcp: false }]);
  assert.equal(plain?.command, adapter.id);
  assert.equal(plain?.connectMcp, undefined);
});

test('only presets with MCP have an MCP install command, and an edit patches nothing else', () => {
  const prefs = { harnesses: {}, commands: rows };
  const [preset, custom] = commandRows(prefs, [{ ...adapter, mcpInstallCommand: 'grove mcp add' }]);
  assert.equal(preset?.mcpInstallCommand, 'grove mcp add');
  assert(custom && !('mcpInstallCommand' in custom));
  const [plain] = commandRows(prefs, [{ ...adapter, supportsMcp: false, mcpInstallCommand: 'grove mcp add' }]);
  assert(plain && !('mcpInstallCommand' in plain));
  for (const text of ['grove mcp add "a b"', '']) {
    const saved = beginCommandFormSubmit(editCommandFormCommand(openCommandForm(1, 'preset', preset), text, 'mcpInstallCommand'));
    assert.deepEqual(saved.ok && saved.mutation, { kind: 'setHarness', id: 'one', patch: { mcpInstallCommand: text } });
  }
  const refused = beginCommandFormSubmit(editCommandFormCommand(openCommandForm(1, 'preset', preset), 'grove "', 'mcpInstallCommand'));
  assert.equal(!refused.ok && refused.form?.invalidField, 'mcpInstallCommand');
});

test('enable, remove and restore are separate preference patches even for overlapping IDs', () => {
  const [preset, custom] = defaults;
  assert(preset && custom);
  assert.deepEqual(toggleCommand(preset, false), { kind: 'setHarness', id: 'one', patch: { enabled: false } });
  assert.deepEqual(toggleCommand(custom, true), { kind: 'updateCommand', id: 'one', enabled: true });
  assert.deepEqual(removeCommand(custom), { kind: 'removeCommand', id: 'one' });
  assert.deepEqual(removeCommand(preset), {
    kind: 'setHarness', id: 'one', patch: { removed: true, enabled: false },
  });
  assert.deepEqual(restorePreset(preset.id), {
    kind: 'setHarness', id: 'one', patch: { removed: false, enabled: true },
  });
});

test('all four fields guard Add, Edit and preset drafts from switches, including delayed saves', () => {
  for (const field of ['command', 'arguments', 'installCommand', 'installArguments'] as const) {
    const preset = switchCommandForm(undefined, defaults, 1, one.id, true);
    const custom = switchCommandForm(undefined, defaults, 1, one.id);
    assert(preset?.mode === 'preset' && preset.command === adapter.command);
    assert(custom?.mode === 'edit' && custom.command === one.command);
    for (const form of [preset, custom, openCommandForm(1, 'add')]) {
      assert(canSwitchCommandForm(form, defaults));
      const dirty = editCommandFormCommand(form, 'changed', field)!;
      assert(!canSwitchCommandForm(dirty, defaults));
      assert.equal(switchCommandForm(dirty, defaults, 2, one.id, true), dirty);
      assert(canSwitchCommandForm(editCommandFormCommand(dirty, form[field], field), defaults));
    }
    const started = beginCommandFormSubmit(preset, defaults);
    assert(started.ok && !canSwitchCommandForm(started.form, defaults));
    const newer = editCommandFormCommand(started.form, 'newer', field)!;
    const reply = { ok: true, preferences: { commands: rows, harnesses: { one: { enabled: true } } } } as const;
    const held = finishCommandFormSubmit(newer, 1, started.draftSeq, reply, defaults);
    assert(held.form?.mode === 'preset' && held.form[field] === 'newer' && !held.closed);
    const next = beginCommandFormSubmit(held.form, defaults);
    assert(next.ok && next.mutation.kind === 'setHarness' && next.mutation.patch[field] === 'newer');
    const failed = finishCommandFormSubmit(newer, 1, 0, { ok: false, error: 'Save failed.' }, defaults);
    assert(failed.form && !failed.form.error && failed.form[field] === 'newer');
  }
});

test('a removed preset cannot be edited or silently restored by a delayed save', () => {
  const removed = commandRows({ harnesses: { one: { enabled: false, removed: true } }, commands: rows }, [adapter]);
  assert(removed[0]?.removed);
  assert.equal(switchCommandForm(undefined, removed, 1, one.id, true), undefined);
  const edit = switchCommandForm(undefined, defaults, 1, one.id, true);
  const refused = beginCommandFormSubmit(edit, removed);
  assert(!refused.ok && refused.form?.blocked);
  const started = beginCommandFormSubmit(edit, defaults);
  assert(started.ok);
  const result = finishCommandFormSubmit(started.form, 1, 0, {
    ok: true, preferences: { commands: rows, harnesses: { one: { enabled: true } } },
  }, removed);
  assert(!result.closed && result.form?.blocked && result.form.command === adapter.command);
});
