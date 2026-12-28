import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAgentPreferencesMutation } from '../../../editor/web/agent-preferences-model.ts';
import {
  beginCommandFormSubmit,
  editCommandFormCommand,
  editCommandFormName,
  finishCommandFormSubmit,
  openCommandForm,
} from './command-form.ts';

test('quoted empty executable is rejected without submitting, preserves draft, and saves once after correction', () => {
  let form = openCommandForm(1, 'add');
  form = editCommandFormName(form, 'Local Bot')!;
  form = editCommandFormCommand(form, '""')!;

  const bad = beginCommandFormSubmit(form);
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  assert.equal(bad.reason, 'invalid');
  assert.equal(bad.form?.error, 'Command required.');
  assert.equal(bad.form?.name, 'Local Bot');
  assert.equal(bad.form?.command, '""');

  const badQuote = beginCommandFormSubmit(editCommandFormCommand(bad.form, 'node "unclosed'));
  assert.equal(badQuote.ok, false);
  if (badQuote.ok) return;
  assert.equal(badQuote.reason, 'invalid');
  assert.equal(badQuote.form?.error, 'Unclosed quotation mark.');

  form = editCommandFormCommand(badQuote.form, 'node scripts/bot.mjs')!;
  assert.equal(form.error, undefined);
  const first = beginCommandFormSubmit(form);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.form.submitting, true);
  assert.deepEqual(first.mutation, {
    kind: 'addCommand',
    name: 'Local Bot',
    command: 'node scripts/bot.mjs',
  });

  const duplicate = beginCommandFormSubmit(first.form);
  assert.equal(duplicate.ok, false);
  if (duplicate.ok) return;
  assert.equal(duplicate.reason, 'pending');

  const done = finishCommandFormSubmit(first.form, first.sessionId, first.draftSeq, { ok: true, savedCommandId: 'one', preferences: { commands: [{ id: 'one' }] } });
  assert.equal(done.closed, true);
  assert.equal(done.form, undefined);
});

test('cancelling and reopening a different form before a late reply survives intact', () => {
  const addForm = editCommandFormCommand(editCommandFormName(openCommandForm(1, 'add'), 'Slow Bot'), 'node slow.mjs')!;
  const started = beginCommandFormSubmit(addForm);
  assert.equal(started.ok, true);
  if (!started.ok) return;

  let editForm = openCommandForm(2, 'edit', { id: 'cmd-1', name: 'Local Bot', command: 'node bot.mjs' });
  editForm = editCommandFormName(editForm, 'Local Bot Updated')!;

  const afterLateSuccess = finishCommandFormSubmit(editForm, started.sessionId, started.draftSeq, { ok: true });
  assert.equal(afterLateSuccess.closed, false);
  assert.equal(afterLateSuccess.form?.sessionId, 2);
  assert.equal(afterLateSuccess.form?.name, 'Local Bot Updated');
  assert.equal(afterLateSuccess.form?.command, 'node bot.mjs');

  const afterLateError = finishCommandFormSubmit(editForm, started.sessionId, started.draftSeq, {
    ok: false,
    error: 'Save failed.',
  });
  assert.equal(afterLateError.closed, false);
  assert.equal(afterLateError.form?.error, undefined);
  assert.equal(afterLateError.form?.name, 'Local Bot Updated');
});

test('later drafts survive failed saves and edits made while a slow save is in flight', () => {
  const form1 = editCommandFormCommand(editCommandFormName(openCommandForm(1, 'add'), 'Bot'), 'node bot.mjs')!;
  const started = beginCommandFormSubmit(form1);
  assert.equal(started.ok, true);
  if (!started.ok) return;

  const failed = finishCommandFormSubmit(started.form, started.sessionId, started.draftSeq, {
    ok: false,
    error: 'Save failed.',
  });
  assert.equal(failed.closed, false);
  assert.equal(failed.form?.submitting, false);
  assert.equal(failed.form?.error, 'Save failed.');
  assert.equal(failed.form?.name, 'Bot');
  assert.equal(failed.form?.command, 'node bot.mjs');

  const corrected = editCommandFormCommand(failed.form, 'node bot2.mjs')!;
  const started2 = beginCommandFormSubmit(corrected);
  assert.equal(started2.ok, true);
  if (!started2.ok) return;
  const editedInFlight = editCommandFormCommand(started2.form, 'node bot3.mjs')!;

  const afterEdited = finishCommandFormSubmit(editedInFlight, started2.sessionId, started2.draftSeq, { ok: true, savedCommandId: 'two', preferences: { commands: [{ id: 'two' }] } });
  assert.equal(afterEdited.closed, false);
  assert.equal(afterEdited.form?.submitting, false);
  assert.equal(afterEdited.form?.command, 'node bot3.mjs');
});

for (const [description, reply] of [
  ['no answer', undefined],
  ['ID missing', { ok: true, preferences: { commands: [{ id: 'one' }] } }],
  ['ID blank', { ok: true, savedCommandId: ' ', preferences: { commands: [{ id: ' ' }] } }],
  ['ID absent from answer', { ok: true, savedCommandId: 'one', preferences: { commands: [{ id: 'other' }] } }],
] as const) {
  test('unconfirmed save keeps both fields and prevents another Add • ' + description, () => {
    const started = beginCommandFormSubmit(openCommandForm(1, 'add', { name: 'Grove', command: 'orchard' }));
    assert(started.ok);
    for (const draft of [started.form, editCommandFormCommand(started.form, 'orchard north')!]) {
      const result = finishCommandFormSubmit(draft, 1, started.draftSeq, reply);
      assert(!result.closed && result.form && !result.form.submitting && result.form.blocked);
      assert(result.form.name === draft.name && result.form.command === draft.command);
      assert.equal(result.form.error, 'Save unconfirmed.');
      assert(!result.form.invalidField);
      const next = editCommandFormCommand(editCommandFormName(result.form, 'Park'), 'orchard south')!;
      assert.equal(next.error, result.form.error);
      assert.equal(beginCommandFormSubmit(next).ok, false);
      const separate = beginCommandFormSubmit(openCommandForm(2, 'add', { command: next.command }));
      assert(separate.ok && separate.mutation.kind === 'addCommand');
    }
  });
}

test('a reply for a different saved ID cannot retarget an update', () => {
  const form = openCommandForm(1, 'edit', { id: 'one', name: 'Grove', command: 'orchard' });
  const started = beginCommandFormSubmit(form);
  assert(started.ok);
  const result = finishCommandFormSubmit(started.form, 1, started.draftSeq, {
    ok: true, savedCommandId: 'two', preferences: { commands: [{ id: 'one' }, { id: 'two' }] },
  });
  assert(!result.closed && result.form?.blocked && result.form.id === 'one');
  assert(!beginCommandFormSubmit(result.form).ok);
});

test('a newer removal takes precedence over an old successful acknowledgement', () => {
  const form = openCommandForm(1, 'add', { name: 'Grove', command: 'orchard' });
  const started = beginCommandFormSubmit(form);
  assert(started.ok);
  const draft = editCommandFormCommand(started.form, 'orchard north')!;
  const result = finishCommandFormSubmit(draft, 1, started.draftSeq, {
    ok: true, savedCommandId: 'one', preferences: { commands: [{ id: 'one' }] },
  }, []);
  assert(!result.closed && result.form?.blocked && result.form.command === draft.command);
  assert.equal(result.form.error, 'Saved command not found.');
  assert(!beginCommandFormSubmit(result.form).ok);
});

const fields = {
  installCommand: '"setup tool"',
  installArguments: '--target "two words" ""',
  command: 'orchard "existing argument"',
  arguments: '--name "new argument" \'\'',
};

test('Add and Edit preserve command lines and both separate argument strings', () => {
  const add = openCommandForm(1, 'add', { name: 'Grove', ...fields });
  const started = beginCommandFormSubmit(add);
  assert(started.ok);
  assert.deepEqual(started.mutation, { kind: 'addCommand', name: 'Grove', ...fields });
  const edit = openCommandForm(2, 'edit', { id: 'one', ...fields, installCommand: '' });
  const update = beginCommandFormSubmit(edit);
  assert(update.ok);
  assert.deepEqual(update.mutation, { kind: 'updateCommand', id: 'one', name: '', ...fields, installCommand: '' });
});

test('each command and arguments field validates separately and retains the draft', () => {
  for (const key of ['command', 'arguments', 'installCommand', 'installArguments'] as const) {
    const invalid = openCommandForm(1, 'add', { ...fields, [key]: 'bad "' });
    const result = beginCommandFormSubmit(invalid);
    assert(!result.ok && result.reason === 'invalid' && result.form);
    assert.equal(result.form.invalidField, key);
    assert.equal(result.form.error, 'Unclosed quotation mark.');
    assert.equal(result.form[key], 'bad "');
  }
  const empty = beginCommandFormSubmit(openCommandForm(1, 'add', { ...fields, installCommand: "''" }));
  assert(!empty.ok && empty.form?.invalidField === 'installCommand');
});

test('preset save uses the adapter ID without changing enablement or MCP', () => {
  const form = openCommandForm(1, 'preset', { id: 'codex', name: 'Codex', ...fields, installCommand: '' });
  const started = beginCommandFormSubmit(form);
  assert(started.ok);
  assert.deepEqual(started.mutation, {
    kind: 'setHarness', id: 'codex', patch: { ...fields, installCommand: '' },
  });
  const preferences = { harnesses: { codex: { enabled: false, ...fields, installCommand: '' } }, commands: [] };
  const reply = { ok: true, preferences } as const;
  assert(finishCommandFormSubmit(started.form, 1, 0, reply).closed);
  const wrong = finishCommandFormSubmit(started.form, 1, 0, { ok: true, preferences: { commands: [] } });
  assert(!wrong.closed && wrong.form?.blocked);
});

test('typing install or start arguments during Add keeps the new row ID and the latest draft', () => {
  const started = beginCommandFormSubmit(openCommandForm(1, 'add', fields));
  assert(started.ok);
  let draft = editCommandFormCommand(started.form, '', 'installCommand')!;
  draft = editCommandFormCommand(draft, '""', 'installArguments')!;
  draft = editCommandFormCommand(draft, '"south west"', 'arguments')!;
  const rows = [{ id: 'new', ...fields, enabled: true }];
  const held = finishCommandFormSubmit(draft, 1, started.draftSeq, {
    ok: true, savedCommandId: 'new', preferences: { commands: rows },
  }, rows);
  assert(!held.closed && held.form?.id === 'new');
  const update = beginCommandFormSubmit(held.form, rows);
  assert(update.ok);
  assert.deepEqual(update.mutation, {
    kind: 'updateCommand', id: 'new', arguments: '"south west"', installCommand: '', installArguments: '""',
  });
  const saved = applyAgentPreferencesMutation({ commands: rows, harnesses: {} }, update.mutation);
  assert.deepEqual(saved.commands, [{
    id: 'new', enabled: true, command: fields.command,
    arguments: '"south west"', installCommand: '', installArguments: '""',
  }]);
});

test('a rename leaves command fields with escaped trailing spaces untouched', () => {
  const row = {
    id: 'one', name: 'Grove', command: 'start\\ ', arguments: '--target=path\\ ',
    installCommand: 'setup\\ ', installArguments: '--file=path\\ ',
  };
  const rename = editCommandFormName(openCommandForm(1, 'edit', row), 'Fern');
  const update = beginCommandFormSubmit(rename);
  assert(update.ok);
  assert.deepEqual(update.mutation, { kind: 'updateCommand', id: 'one', name: 'Fern' });
});
