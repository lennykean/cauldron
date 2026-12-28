import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createEnvironmentSettingsBridge } from '../web/environment-settings.ts';

const defaults = { automaticCheckpoints: false, checkpointIntervalMinutes: 5, resumeOnStartup: false };
const name = 'cauldron-environment-settings.cauldron.json';

// Only the browser file handles are replaced. Reads, patches, locks and serialization use the editor store.
function localFiles(t: TestContext) {
  const files = new Map<string, string>();
  const storage = {
    async getDirectory() {
      return {
        async getFileHandle(path: string, options?: { create?: boolean }) {
          if (!options?.create && !files.has(path)) throw new DOMException('Missing', 'NotFoundError');
          return {
            getFile: async () => new Blob([files.get(path) ?? '']),
            async createWritable() {
              let saved: string;
              return {
                async write(data: string) { saved = data; },
                async close() { files.set(path, saved); },
                async abort() { saved = ''; },
              };
            },
          };
        },
      };
    },
  };
  const previous = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'storage', previous);
    else Reflect.deleteProperty(navigator, 'storage');
  });
  return files;
}

test('pilot offers the local backup only, even with opt-ins saved by a prior engine', async (t) => {
  const files = localFiles(t);
  const stored = JSON.stringify({ version: 1, ...defaults, resumeOnStartup: true, automaticCheckpoints: true });
  files.set(name, stored);
  const pilot = createEnvironmentSettingsBridge('cauldron');
  assert.deepEqual(await pilot.read(), { saveEverything: true });
  assert.deepEqual(await createEnvironmentSettingsBridge('stand-ins').read(), { saveEverything: false });
  assert.equal((await pilot.update({ resumeOnStartup: true })).ok, false);
  assert.equal(files.get(name), stored);
});

test('supported settings default off and survive field edits, reopen and folder changes', async (t) => {
  const files = localFiles(t);
  const open = (folder = 'cauldron') => createEnvironmentSettingsBridge(folder, { fullCheckpoints: true });
  const first = open();
  assert.deepEqual((await first.read()).checkpoints, { version: 0, settings: defaults });
  assert.equal(files.size, 0);
  const other = open();
  await Promise.all([first.update({ automaticCheckpoints: true }), other.update({ resumeOnStartup: true })]);
  assert.equal((await first.update({ checkpointIntervalMinutes: 60 })).ok, true);
  assert.deepEqual((await open().read()).checkpoints, {
    version: 3, settings: { automaticCheckpoints: true, checkpointIntervalMinutes: 60, resumeOnStartup: true },
  });
  assert.ok(files.has(name));
  assert.deepEqual((await open('other').read()).checkpoints?.settings, defaults);
});

test('the suspend branch format remains readable and invalid patches leave the file intact', async (t) => {
  const files = localFiles(t);
  const stored = JSON.stringify({ version: 4, ...defaults, resumeOnStartup: true });
  files.set(name, stored);
  const bridge = createEnvironmentSettingsBridge('cauldron', { fullCheckpoints: true });
  assert.equal((await bridge.read()).checkpoints?.settings.resumeOnStartup, true);
  for (const minutes of [0, 0.5, 61, NaN, Infinity]) {
    assert.equal((await bridge.update({ checkpointIntervalMinutes: minutes })).ok, false);
  }
  assert.equal((await bridge.update({ resumeOnStartup: 'false' })).ok, false);
  assert.equal((await bridge.update({ unknown: true })).ok, false);
  assert.equal(files.get(name), stored);
  assert.equal((await bridge.update({ checkpointIntervalMinutes: 1 })).ok, true);
  assert.deepEqual((await bridge.read()).checkpoints, { version: 5, settings: { ...defaults, resumeOnStartup: true, checkpointIntervalMinutes: 1 } });
});

test('read or validation failure exposes no preferences and preserves the original', async (t) => {
  const files = localFiles(t);
  const bridge = createEnvironmentSettingsBridge('cauldron', { fullCheckpoints: true });
  for (const bad of ['{', '', JSON.stringify({ version: 1, epoch: 'default', ...defaults, automaticCheckpoints: true, resumeOnStartup: 1 })]) {
    files.set(name, bad);
    const answer = await bridge.read();
    assert.ok(answer.error);
    assert.equal(answer.checkpoints, undefined);
    assert.equal((await bridge.update({ automaticCheckpoints: true })).ok, false);
    assert.equal(files.get(name), bad);
  }
});

test('a failed write reports storage full and retains the last commit', async (t) => {
  const files = localFiles(t);
  const bridge = createEnvironmentSettingsBridge('cauldron', { fullCheckpoints: true });
  assert.ok((await bridge.update({ checkpointIntervalMinutes: 10 })).ok);
  t.mock.method(files, 'set', () => { throw new DOMException('Full', 'QuotaExceededError'); });
  assert.deepEqual(await bridge.update({ automaticCheckpoints: true }), { ok: false, error: 'Storage full.' });
  assert.deepEqual((await bridge.read()).checkpoints, { version: 1, settings: { ...defaults, checkpointIntervalMinutes: 10 } });
});

test('container editor commands forward reads and updates to the configured folder', async (t) => {
  const files = localFiles(t);
  const editor = new URL('./settings-workbench/', import.meta.url).href;
  // Capture the command table supplied to the workbench without opening a page.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === editor + 'open-editor.js') return { url: specifier, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
      if (url === editor + 'open-editor.js') {
        return {
          format: 'module', shortCircuit: true,
          source: `export function openEditor({ commands }) {
            return { commands: { executeCommand: (id, ...args) => commands.find(c => c.id === id).run(...args) } };
          }`,
        };
      }
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { openContainerEditor } = await import('../../extension/container-tools/page.ts');
  const unused = () => { throw new Error('Unexpected engine call'); };
  const { commands } = await openContainerEditor({
    editor, extensions: editor, usesProxy: false,
    about: () => ({ confirmClose: false }),
    clients: unused, look: unused, enter: unused, go: unused, connect: unused, useProxy: unused,
    environmentSettings: createEnvironmentSettingsBridge('preview', { fullCheckpoints: true }),
  });
  const settings = { ...defaults, resumeOnStartup: true };
  assert.deepEqual(await commands.executeCommand('_cauldron.updateEnvironmentSettings', { resumeOnStartup: true }), {
    ok: true, settings, version: 1,
  });
  assert.deepEqual(await commands.executeCommand('_cauldron.readEnvironmentSettings'), {
    saveEverything: false, checkpoints: { settings, version: 1 },
  });
  assert.ok(files.has('cauldron-environment-settings.preview.json'));
  assert.ok(!files.has(name));
});
