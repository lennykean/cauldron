import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAgentPreferencesMutation,
  DEFAULT_HARNESS_ADAPTERS,
  normalizeAgentPreferences,
  parseStoredAgentPreferences,
  resolveHarnessPreference,
  validateAgentCommandText,
  validateHarnessArguments,
  type HarnessAdapterMetadata,
  type HarnessPreference,
} from '../web/agent-preferences-model.ts';
import { ValidationError } from '../web/opfs-versioned-store.ts';

test('adapter metadata defaults MCP on for Claude Code only and never assumes extra capabilities', () => {
  assert.deepEqual(
    DEFAULT_HARNESS_ADAPTERS.map((a) => ({
      id: a.id,
      name: a.name,
      defaultEnabled: a.defaultEnabled,
      supportsArguments: a.supportsArguments,
      supportsMcp: a.supportsMcp,
      defaultConnectMcp: a.defaultConnectMcp,
    })),
    [
      { id: 'claude', name: 'Claude Code', defaultEnabled: true, supportsArguments: true, supportsMcp: true, defaultConnectMcp: true },
      { id: 'codex', name: 'Codex', defaultEnabled: true, supportsArguments: true, supportsMcp: true, defaultConnectMcp: false },
      { id: 'opencode', name: 'OpenCode', defaultEnabled: true, supportsArguments: true, supportsMcp: true, defaultConnectMcp: false },
      { id: 'agy', name: 'Antigravity', defaultEnabled: true, supportsArguments: true, supportsMcp: true, defaultConnectMcp: false },
    ],
  );
  const minimalAdapter: HarnessAdapterMetadata = {
    id: 'minimal',
    name: 'Minimal',
    defaultEnabled: true,
    supportsArguments: false,
    supportsMcp: false,
  };
  assert.deepEqual(resolveHarnessPreference(minimalAdapter, undefined), { enabled: true });
  assert.throws(
    () =>
      applyAgentPreferencesMutation(
        { harnesses: {}, commands: [] },
        { kind: 'setHarness', id: 'minimal', patch: { connectMcp: true } },
        [minimalAdapter],
      ),
    ValidationError,
  );
});

test('preset start and install defaults split into distinct words without running a command', () => {
  const defaults = DEFAULT_HARNESS_ADAPTERS.map(adapter => resolveHarnessPreference(adapter));
  assert.deepEqual(defaults.map(pref => pref.command), ['claude', 'codex', 'opencode', 'agy']);
  assert.deepEqual(defaults.map(pref => {
    const install = validateAgentCommandText(pref.installCommand!, pref.installArguments);
    assert.ok(install.ok);
    return install.words;
  }), [
    ['bash', '-c', 'set -eo pipefail; curl -fsSL https://claude.ai/install.sh | bash'],
    ['npm', 'install', '-g', '@openai/codex'],
    ['npm', 'install', '-g', '@opencode/cli'],
    ['bash', '-c', 'set -eo pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash'],
  ]);
});

test('MCP install commands are single lines that can be edited, cleared and refused', () => {
  const commands = DEFAULT_HARNESS_ADAPTERS.map((adapter) => resolveHarnessPreference(adapter).mcpInstallCommand);
  for (const [index, command] of commands.entries()) {
    const checked = validateAgentCommandText(command!);
    assert(checked.ok);
    assert.deepEqual(checked.words.slice(0, 3), [DEFAULT_HARNESS_ADAPTERS[index]!.id, 'mcp', 'add']);
    assert.equal(checked.words.at(-1), '/opt/cauldron/libexec/editor-mcp');
  }
  const save = (mcpInstallCommand: string) => parseStoredAgentPreferences(JSON.parse(JSON.stringify(applyAgentPreferencesMutation(
    { harnesses: {}, commands: [] }, { kind: 'setHarness', id: 'agy', patch: { mcpInstallCommand } })))).harnesses.agy;
  assert.equal(save('agy mcp add x "a b"')?.mcpInstallCommand, 'agy mcp add x "a b"');
  assert.equal(resolveHarnessPreference(DEFAULT_HARNESS_ADAPTERS[3]!, save('  ')).mcpInstallCommand, '');
  assert.throws(() => save('agy "'), ValidationError);
});

test('removal, restore and explicit blanks preserve overrides without copying adapter defaults', () => {
  const adapter = { ...DEFAULT_HARNESS_ADAPTERS[0]!, arguments: '--old' };
  const id = adapter.id;
  const patch = { command: '"/tools/my agent"', arguments: '', installCommand: ' ', installArguments: '', connectMcp: false };
  const saved = applyAgentPreferencesMutation({ harnesses: {}, commands: [] }, { kind: 'setHarness', id, patch }, [adapter]);
  const removed = applyAgentPreferencesMutation(saved, { kind: 'setHarness', id, patch: { removed: true, enabled: false } });
  const roundTrip = normalizeAgentPreferences(parseStoredAgentPreferences(JSON.parse(JSON.stringify(removed))));
  const pref = roundTrip.harnesses[id]!;
  assert.equal(resolveHarnessPreference(adapter, { ...pref, enabled: true }).enabled, false);
  const restored = applyAgentPreferencesMutation(roundTrip, { kind: 'setHarness', id, patch: { removed: false, enabled: true } });
  assert.deepEqual(resolveHarnessPreference(adapter, restored.harnesses[id]), {
    ...patch, installCommand: '', mcpInstallCommand: adapter.mcpInstallCommand, enabled: true, removed: false,
  });
  assert.equal(pref.removed, true);
  assert.equal(pref.enabled, false);
  const toggle = applyAgentPreferencesMutation({ harnesses: {}, commands: [] }, { kind: 'setHarness', id, patch: { enabled: false } });
  assert.equal(toggle.harnesses[id]?.installCommand, undefined);
  assert.equal(resolveHarnessPreference(adapter, toggle.harnesses[id]).arguments, '--old');
});

test('legacy command lines and separate quoted arguments survive partial edits and serialization', () => {
  const command = 'node "bot file.mjs"';
  const legacy = { id: 'old', enabled: true, command };
  const initial = parseStoredAgentPreferences({ harnesses: {}, commands: [legacy] });
  assert.deepEqual(initial.commands, [legacy]);
  const fields = { arguments: '--title "two words" ""', installCommand: 'tools', installArguments: "add 'a b'" };
  const added = applyAgentPreferencesMutation(initial, { kind: 'addCommand', command, ...fields }, undefined, () => 'new');
  const edited = applyAgentPreferencesMutation(added, { kind: 'updateCommand', id: 'old', ...fields });
  const disabled = applyAgentPreferencesMutation(edited, { kind: 'updateCommand', id: 'old', enabled: false, name: 'Local' });
  const saved = normalizeAgentPreferences(parseStoredAgentPreferences(disabled));
  assert.deepEqual(saved.commands, [
    { ...legacy, ...fields, name: 'Local', enabled: false },
    { ...legacy, ...fields, id: 'new' },
  ]);
  const row = saved.commands[0]!;
  const checked = validateAgentCommandText(row.command, row.arguments);
  assert.ok(checked.ok);
  assert.deepEqual(checked.words, ['node', 'bot file.mjs', '--title', 'two words', '']);
  assert.equal(validateAgentCommandText('node "broken', 'across fields"').ok, false);
  assert.equal(validateAgentCommandText('', '--arg').ok, false);
});

test('an escaped final space stays part of an argument across edits, storage and launch', () => {
  const fields = {
    command: '  tool --label a\\   ', arguments: '--value b\\  ',
    installCommand: 'manager add c\\ ', installArguments: '--tag d\\ ',
  };
  const adapter = DEFAULT_HARNESS_ADAPTERS[0]!;
  const saved = applyAgentPreferencesMutation({ harnesses: {}, commands: [] }, { kind: 'setHarness', id: adapter.id, patch: fields });
  const reloaded = parseStoredAgentPreferences(JSON.parse(JSON.stringify(saved)));
  const prefs = resolveHarnessPreference(adapter, reloaded.harnesses[adapter.id]);
  assert.deepEqual(validateAgentCommandText(prefs.command!, prefs.arguments), {
    ok: true, command: 'tool --label a\\ ', words: ['tool', '--label', 'a ', '--value', 'b '],
  });
  assert.deepEqual(validateAgentCommandText(prefs.installCommand!, prefs.installArguments), {
    ok: true, command: 'manager add c\\ ', words: ['manager', 'add', 'c ', '--tag', 'd '],
  });
  assert.deepEqual(validateHarnessArguments('  value\\\\  '), { ok: true, value: 'value\\\\' });
});

test('malformed start and install fields are rejected on write and on disk, even when disabled', () => {
  const current = { harnesses: {}, commands: [{ id: 'c1', command: 'agent', enabled: false }] };
  for (const bad of [
    { command: '' }, { command: 1 }, { command: 'agent\0' }, { arguments: false }, { arguments: '"broken' },
    { installCommand: "''" }, { installCommand: null }, { installArguments: [] }, { installArguments: "'broken" },
  ]) {
    const patch = bad as Partial<HarnessPreference>;
    assert.throws(() => applyAgentPreferencesMutation(current, { kind: 'setHarness', id: 'agy', patch }), ValidationError);
    assert.throws(() => applyAgentPreferencesMutation(current, { kind: 'addCommand', command: 'agent', ...patch }), ValidationError);
    assert.throws(() => applyAgentPreferencesMutation(current, { kind: 'updateCommand', id: 'c1', ...patch }), ValidationError);
    assert.throws(() => parseStoredAgentPreferences({ ...current, harnesses: { agy: { enabled: false, ...bad } } }), SyntaxError);
    assert.throws(() => parseStoredAgentPreferences({ ...current, commands: [{ ...current.commands[0], ...bad }] }), SyntaxError);
  }
  assert.throws(() => parseStoredAgentPreferences({ ...current, harnesses: { codex: { enabled: false, removed: 'yes' } } }), SyntaxError);
});

test('command and argument validation rejects empty executables and unclosed quotes while keeping empty arguments', () => {
  for (const empty of ['', '   ', '""', "''", '"" --flag', "'' --flag"]) {
    assert.deepEqual(validateAgentCommandText(empty), { ok: false, error: 'Command required.' });
  }
  assert.deepEqual(validateAgentCommandText('node "unclosed'), { ok: false, error: 'Unclosed quotation mark.' });
  assert.deepEqual(validateHarnessArguments('--flag "unclosed'), { ok: false, error: 'Unclosed quotation mark.' });

  const withEmptyArg = validateAgentCommandText('node script.js ""');
  assert.equal(withEmptyArg.ok, true);
  if (withEmptyArg.ok) assert.deepEqual(withEmptyArg.words, ['node', 'script.js', '']);
});

test('parseStoredAgentPreferences strictly rejects malformed-but-parseable JSON and accepts valid stored envelopes', () => {
  const valid = parseStoredAgentPreferences({
    epoch: 'e1',
    version: 2,
    harnesses: { claude: { enabled: true, arguments: '--verbose', connectMcp: false } },
    commands: [{ id: 'cmd-uuid-1', name: 'Bot', command: 'node bot.mjs', enabled: true }],
  });
  assert.equal(valid.harnesses.claude?.connectMcp, false);
  assert.equal(valid.commands[0]?.id, 'cmd-uuid-1');

  const malformedCases: unknown[] = [
    null,
    [],
    {},
    { harnesses: {} },
    { commands: [] },
    { harnesses: [], commands: [] },
    { harnesses: { claude: { enabled: 'yes' } }, commands: [] },
    { harnesses: { claude: { enabled: true, arguments: '--bad "quote' } }, commands: [] },
    { harnesses: { claude: { enabled: true, connectMcp: 'true' } }, commands: [] },
    { harnesses: {}, commands: { corrupted: 'saved-entry' } },
    { harnesses: {}, commands: [{ id: '', command: 'node bot.mjs', enabled: true }] },
    {
      harnesses: {},
      commands: [
        { id: 'dup', command: 'node a.mjs', enabled: true },
        { id: 'dup', command: 'node b.mjs', enabled: true },
      ],
    },
    { harnesses: {}, commands: [{ id: 'c1', command: 'node "unclosed', enabled: true }] },
    { harnesses: {}, commands: [{ id: 'c1', command: 'node bot.mjs', enabled: 'true' }] },
    { harnesses: {}, commands: [{ id: 'c1', name: 42, command: 'node bot.mjs', enabled: true }] },
  ];
  for (const bad of malformedCases) {
    assert.throws(() => parseStoredAgentPreferences(bad), SyntaxError, `Expected SyntaxError for ${JSON.stringify(bad)}`);
  }
});

test('saved command mutations assign stable UUIDs independent of command text and preserve ids across edits', () => {
  const ids = ['uuid-1', 'uuid-2'];
  let state = { harnesses: {}, commands: [] as readonly { id: string; name?: string; command: string; enabled: boolean }[] };
  state = applyAgentPreferencesMutation(state, { kind: 'addCommand', name: 'Bot', command: 'node bot.mjs' }, DEFAULT_HARNESS_ADAPTERS, () => ids.shift()!);
  assert.equal(state.commands[0]?.id, 'uuid-1');
  state = applyAgentPreferencesMutation(state, { kind: 'updateCommand', id: 'uuid-1', command: 'python3 bot.py', enabled: false });
  assert.equal(state.commands[0]?.id, 'uuid-1');
  assert.equal(state.commands[0]?.command, 'python3 bot.py');
  assert.equal(state.commands[0]?.enabled, false);
});
