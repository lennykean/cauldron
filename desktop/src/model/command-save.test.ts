// Inert bridge and form comparison. No command execution, user storage or browser.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  beginCommandFormSubmit,
  editCommandFormCommand,
  editCommandFormName,
  finishCommandFormSubmit,
  openCommandForm,
  type CommandFormDraft,
} from './command-form.ts';
import {
  AgentPreferencesStore,
  type AgentPreferencesBackend,
  type VersionedAgentPreferences,
} from '../../../editor/web/agent-preferences.ts';
import { createAgentPreferencesBridge } from '../../../editor/web/agent-preferences-bridge.ts';

const original = { name: 'Grove', command: 'orchard north' };
const revised = 'orchard south';
const add = (session = 1) => openCommandForm(session, 'add', original);

function fixture(t: TestContext) {
  let saved: VersionedAgentPreferences = { version: 0, preferences: { harnesses: {}, commands: [] } };
  let fail = false;
  const backend: AgentPreferencesBackend = {
    async read() { return structuredClone(saved); },
    async mutate(_, update) {
      if (fail) {
        fail = false;
        throw new Error('synthetic write refusal');
      }
      const preferences = update(structuredClone(saved.preferences));
      saved = { version: saved.version + 1, preferences };
      return structuredClone(saved);
    },
  };
  function connection() {
    const store = new AgentPreferencesStore('inert', {
      backend,
      notifier: { post() {}, subscribe() { return () => {}; } },
    });
    t.after(() => store.dispose());
    return createAgentPreferencesBridge(store);
  }
  const bridge = connection();
  const other = connection();
  const rows = () => saved.preferences.commands;
  const kinds: string[] = [];

  // Hold the reply between persistence and settling the form. Pass the real bridge
  // answer to the finisher. The old finisher ignores the saved ID even if supplied.
  async function submit(form: CommandFormDraft, refuse = false) {
    const started = beginCommandFormSubmit(form);
    assert(started.ok);
    kinds.push(started.mutation.kind);
    fail = refuse;
    const release = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const pending = bridge.update(started.mutation).then(async answer => {
      answered.resolve();
      await release.promise;
      return answer;
    });
    await Promise.race([answered.promise, pending]);
    return {
      form: started.form,
      async settle(...input: [] | [CommandFormDraft | undefined]) {
        const current = input.length ? input[0] : started.form; // explicit undefined means cancellation
        release.resolve();
        const answer = await pending;
        const result = finishCommandFormSubmit(current, started.sessionId, started.draftSeq, answer);
        return { ...result, answer, id: answer.ok ? answer.savedCommandId : undefined };
      },
    };
  }
  return { submit, other, rows, kinds, writes: () => saved.version };
}

for (const edit of ['command', 'both fields', 'intervening disable', 'intervening deletion']) {
  test('same Add form • ' + edit, async t => {
    const f = fixture(t);
    const first = await f.submit(add());
    let draft = editCommandFormCommand(first.form, revised)!;
    if (edit === 'both fields') draft = editCommandFormName(draft, 'Sprout')!;
    const duplicate = beginCommandFormSubmit(draft);
    assert(!duplicate.ok && duplicate.reason === 'pending');
    const held = await first.settle(draft);
    assert(held.answer.ok && held.id && !held.closed && held.form);
    const id = held.id;
    assert.equal(f.writes(), 1);
    assert.equal(f.rows().length, 1);
    assert(f.rows()[0]?.id === id && f.rows()[0].enabled && f.rows()[0].command === original.command);
    assert(!held.form.submitting && held.form.command === revised && held.form.name === draft.name);
    assert.equal(held.form.mode, 'add', 'the inline form must remain in its original location');
    const disable = edit === 'intervening disable';
    const remove = edit === 'intervening deletion';
    if (disable) assert((await f.other.update({ kind: 'updateCommand', id, enabled: false })).ok);
    if (remove) assert((await f.other.update({ kind: 'removeCommand', id })).ok);
    if (disable) assert(f.rows()[0]?.enabled === false);
    if (remove) assert.equal(f.rows().length, 0);

    const second = await f.submit(held.form);
    const result = await second.settle();
    const rows = f.rows();
    t.diagnostic(JSON.stringify({
      mutations: f.kinds, writes: f.writes(), success: result.answer.ok, sameId: result.id === id,
      rows: rows.map(row => ({
        sameId: row.id === id, enabled: row.enabled, sameName: row.name === draft.name,
        previous: row.command === original.command, revised: row.command === revised,
      })),
    }));
    if (remove) {
      assert.equal(rows.length, 0, 'second Save recreated a deleted row');
      assert(!result.answer.ok && result.answer.error === 'Saved command not found.');
      assert(!result.closed && result.form?.command === revised && result.form.error === result.answer.error);
    } else {
      assert.equal(rows.length, 1, 'second Save duplicated a command');
      assert(result.answer.ok && result.id === id && result.closed && !result.form);
      assert(rows[0]?.id === id && rows[0].enabled === !disable);
      assert(rows[0].name === draft.name && rows[0].command === revised);
    }
    assert.deepEqual(f.kinds, ['addCommand', 'updateCommand']);
    assert.equal(f.writes(), disable ? 3 : 2);
  });
}

for (const disable of [false, true]) {
  test('a separate identical Add stays distinct, prior disabled ' + disable, async t => {
    const f = fixture(t);
    const one = await (await f.submit(add())).settle();
    assert(one.id && one.closed);
    if (disable) assert((await f.other.update({ kind: 'updateCommand', id: one.id, enabled: false })).ok);
    const two = await (await f.submit(add(2))).settle();
    assert(two.id && two.id !== one.id && two.closed);
    const [a, b] = f.rows();
    assert.equal(f.rows().length, 2);
    assert(a?.id === one.id && b?.id === two.id && a.enabled === !disable && b.enabled);
    assert(a.name === b.name && a.command === b.command);
    assert.deepEqual(f.kinds, ['addCommand', 'addCommand']);
  });
}

for (const edited of [false, true]) {
  test('failed first Add and explicit corrected Save, later edit ' + edited, async t => {
    const f = fixture(t);
    const one = await f.submit(add(), true);
    const draft = edited ? editCommandFormCommand(one.form, revised)! : one.form;
    const failed = await one.settle(draft);
    assert(!failed.answer.ok && !failed.closed && failed.form && !failed.form.submitting);
    assert(failed.form.command === draft.command && failed.form.name === draft.name && !failed.form.id);
    assert.equal(failed.form.error, edited ? undefined : 'Save failed.');
    assert.equal(f.writes(), 0);
    const corrected = editCommandFormCommand(failed.form, revised)!;
    const done = await (await f.submit(corrected)).settle();
    assert(done.id && done.closed && f.rows()[0]?.id === done.id && f.rows()[0].command === revised);
    assert.equal(f.rows().length, 1);
    assert.deepEqual(f.kinds, ['addCommand', 'addCommand']);
  });
}

for (const fail of [false, true]) {
  for (const replace of [false, true]) {
    test('reply after ' + (replace ? 'replacement' : 'cancel') + ', failed ' + fail, async t => {
      const f = fixture(t);
      const old = await f.submit(add(), fail);
      const replacement = openCommandForm(2, 'edit', { ...original, id: 'other' });
      const next = beginCommandFormSubmit(editCommandFormCommand(replacement, revised));
      assert(next.ok);
      const current = replace ? next.form : undefined;
      const before = structuredClone(current);
      const result = await old.settle(current);
      assert.equal(result.answer.ok, !fail);
      assert(!result.closed && result.form === current);
      assert(JSON.stringify(current) === JSON.stringify(before));
      assert.equal(f.writes(), fail ? 0 : 1);
      assert.equal(f.rows().length, fail ? 0 : 1);
      assert.deepEqual(f.kinds, ['addCommand']);
    });
  }
}

test('Edit with later typing updates its own disabled entry beside an identical name', async t => {
  const f = fixture(t);
  const one = await (await f.submit(add())).settle();
  const two = await (await f.submit(add(2))).settle();
  assert(one.id && two.id && one.id !== two.id);
  assert((await f.other.update({ kind: 'updateCommand', id: two.id, enabled: false })).ok);
  const first = await f.submit(openCommandForm(3, 'edit', { ...original, id: two.id }));
  const held = await first.settle(editCommandFormCommand(first.form, revised));
  assert(held.form && !held.closed && held.form.mode === 'edit' && held.id === two.id);
  const second = await (await f.submit(held.form)).settle();
  assert(second.closed && second.id === two.id);
  assert.equal(f.rows().length, 2);
  const [a, b] = f.rows();
  assert(a?.id === one.id && a.enabled && a.command === original.command);
  assert(b?.id === two.id && !b.enabled && b.command === revised);
  assert.deepEqual(f.kinds, ['addCommand', 'addCommand', 'updateCommand', 'updateCommand']);
});

test('editing one field keeps a concurrent rename and command from another window', async t => {
  const f = fixture(t);
  const { id } = await (await f.submit(add())).settle();
  assert(id);
  const draft = editCommandFormCommand(openCommandForm(2, 'edit', f.rows()[0]), '--local', 'arguments')!;
  assert((await f.other.update({ kind: 'updateCommand', id, name: 'Fern', command: revised })).ok);
  const result = await (await f.submit(draft)).settle();
  assert(result.closed);
  assert.deepEqual(f.rows()[0], { id, enabled: true, name: 'Fern', command: revised, arguments: '--local' });
});

test('a preset edit overrides only the field changed, including an explicit blank', async t => {
  const f = fixture(t);
  const { adapters } = await f.other.read();
  const preset = adapters.find(adapter => adapter.installCommand);
  assert(preset);
  const form = openCommandForm(1, 'preset', preset);
  const change = editCommandFormCommand(form, '', 'installCommand')!;
  const result = await (await f.submit(change)).settle();
  assert(result.closed);
  const { preferences } = await f.other.read();
  assert.deepEqual(preferences.harnesses[preset.id], { enabled: preset.defaultEnabled, installCommand: '' });
});

test('a later draft compares with the confirmed save even after an undo during submission', async t => {
  const f = fixture(t);
  const { id } = await (await f.submit(add())).settle();
  assert(id);
  const change = editCommandFormCommand(openCommandForm(2, 'edit', f.rows()[0]), revised)!;
  const pending = await f.submit(change);
  const held = await pending.settle(editCommandFormCommand(pending.form, original.command));
  assert(held.form);
  assert((await f.other.update({ kind: 'updateCommand', id, arguments: '--other' })).ok);
  const result = await (await f.submit(held.form)).settle();
  assert(result.closed);
  assert.deepEqual(f.rows()[0], { id, enabled: true, ...original, arguments: '--other' });
});

test('typing during Add must not undo a rename before the next Save', async t => {
  const f = fixture(t);
  const first = await f.submit(add());
  const held = await first.settle(editCommandFormCommand(first.form, revised));
  assert(held.form && held.id);
  const id = held.id;
  assert((await f.other.update({ kind: 'updateCommand', id, name: 'Fern' })).ok);
  const result = await (await f.submit(held.form)).settle();
  assert(result.closed);
  assert.deepEqual(f.rows(), [{ id, enabled: true, name: 'Fern', command: revised }]);
});
