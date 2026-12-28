import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import '../../desktop/test/names.ts';
import { openEditor } from '../page/open-editor.ts';
import { verifiedDrafts } from '../web/editor-backup-cleanup.ts';
import { opfsEditorBackupStore } from '../web/editor-backup-store.ts';

interface Provider {
  workspace: { id?: string; folderUri?: string; workspaceUri?: string };
  open(target: { folderUri: string }, options: { reuse: boolean }): Promise<boolean>;
}

function browser(t: TestContext) {
  const base = new URL('./folder-editor/', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === base + 'open-editor.js') return next(new URL('../page/open-editor.ts', import.meta.url).href, context);
      if (specifier.startsWith(base)) return { url: specifier, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
      if (url.endsWith('/container-tools/agents/index.ts') || url.endsWith('/container-tools/terminals/index.ts')) {
        return { format: 'module', shortCircuit: true, source: 'export class Agents {} export class Terminals extends EventTarget {}' };
      }
      if (!url.startsWith(base)) return next(url, context);
      return { format: 'module', shortCircuit: true, source: `
        export const URI = { parse: value => value, revive: value => value };
        export function setStorageDefaults() {}
        export function setTitle() {}
        export function setTitleButton(button) {
          globalThis.seen.name = button.name;
          return { label: button.name, rename(name) { this.label = globalThis.seen.name = name; } };
        }
        export function setTerminals() {}
        export function setAgents() {}
        export function setDoors() {}
        export function addFirstViewContainer() {}
        export function setWhereFolderIs(where) { globalThis.seen.where = where; }
        export function setStartupBackupRecovery(run) { run({}); }
        export function create(body, { workspaceProvider, userHome, windowIndicator }) {
          Object.assign(globalThis.seen, { workspaceProvider, userHome, windowIndicator });
        }
      ` };
    },
  });
  const seen = {} as { workspaceProvider: Provider; userHome: string; windowIndicator: { label: string }; name: string; where: string; backup?: string; opened?: string };
  const location = new URL('https://example.invalid/?project=shop');
  const globals = {
    seen, location, window: { open(url: string) { seen.opened = url; } },
    document: { createElement: () => ({}), head: { append(link: { onload(): void }) { link.onload(); } } },
  };
  const previous = new Map([...Object.keys(globals), '_VSCODE_FILE_ROOT'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    hooks.deregister();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, globals);
  return {
    base, location, seen,
    async show(name: string, off = false) {
      location.searchParams.set('project', name);
      await openEditor({
        location: base, extensions: [], name: 'Cauldron', place: { command: 'open', tooltip: 'Project' },
        folder: off ? undefined : { uri: 'file:///app', id: 'environment-' + name, name, home: 'file:///home/dev', where: 'in ' + name + '-dev' },
        workspace: off ? 'off/' + name : 'Cauldron', title: off ? name : undefined,
        startupBackupRecovery: { async run(_bridge, id) { seen.backup = id; } },
      });
      return seen.workspaceProvider;
    },
  };
}

async function containers(t: TestContext) {
  const { base, seen, location } = browser(t);
  const { openContainerEditor } = await import('../../extension/container-tools/page.ts');
  const unused = () => { throw new Error('Unexpected engine call'); };
  return async (name: string, container: string | undefined, isOff = false, isEnvironment = false) => {
    location.search = '?folder=file%3A%2F%2F%2Froot';
    await openContainerEditor({
      editor: base, extensions: base, usesProxy: false,
      about: () => ({ confirmClose: false }),
      place: Promise.resolve({ container, name, containerName: name, folder: '/', home: '/root', isEnvironment, isOff }),
      clients: unused, look: unused, enter: unused, go: unused, connect: unused, useProxy: unused,
      startupBackupRecovery: { async run(_bridge, id) { seen.backup = id; } },
    });
    const { workspace } = seen.workspaceProvider;
    if (!isOff) assert.equal(workspace.id, seen.backup);
    return { workspace, backup: seen.backup! };
  };
}

test('a renamed container keeps its Hot Exit and pending drafts when another container takes the name', async t => {
  const open = await containers(t);
  const a = 'a'.repeat(64);
  const first = await open('web', a);
  const archive = await open('archive', a);
  const other = await open('web', 'b'.repeat(64));
  const id = 'file:///root/note';
  const meta = { id, viewId: 'workspace:' + first.backup + ':original' };
  const store = opfsEditorBackupStore('test');
  t.mock.method(store, 'readBackup', async () => ({ meta }));
  const tagged = (workspace: string) => verifiedDrafts(store, {
    viewId: 'workspace:' + workspace + ':next', id, typeId: '', keys: ['original'],
  }, new Set());
  assert.deepEqual(await tagged(other.backup), [], 'another web must not retire the original draft');
  assert.deepEqual(await tagged(archive.backup), [meta]);
  assert.deepEqual(first, archive);
  assert.notDeepEqual(first, other);
  assert.doesNotMatch(first.backup, /^container-/, 'an old name can itself be an ID');
  assert.deepEqual(await tagged('container-web'), []);
  assert.deepEqual((await open('web', a, false, true)).workspace, { folderUri: 'file:///root', id: 'environment-web' });
  assert.equal((await open('web', undefined, false, true)).backup, 'environment-web');
  await assert.rejects(open('web', undefined), /Missing container ID/);
});

test('a stopped container has its own workspace across renames, separate from a stopped project', async t => {
  const open = await containers(t);
  const first = await open('web', 'a', true);
  assert.notDeepEqual(first.workspace, (await open('web', 'b', true)).workspace);
  assert.deepEqual(first, await open('archive', 'a', true));
  assert.notDeepEqual(first, await open('web', undefined, true, true));
});

test('Open Folder keeps project identity for the title, home, workspace and recovery', async (t) => {
  const { location, seen, show } = browser(t);
  const first = await show('shop');
  const folderUri = 'file:///workspace';
  await first.open({ folderUri }, { reuse: false });
  assert.equal(new URL(seen.opened!).searchParams.get('folder'), folderUri);
  assert.equal(location.searchParams.has('folder'), false);
  await first.open({ folderUri }, { reuse: true });
  assert.equal(location.searchParams.get('folder'), folderUri);
  for (const name of ['shop', 'blog']) {
    const opened = await show(name);
    assert.deepEqual(opened.workspace, { folderUri, id: 'environment-' + name });
    assert.equal(seen.backup, opened.workspace.id);
    assert.equal(seen.name, name);
    assert.equal(seen.where, 'in ' + name + '-dev');
    assert.equal(seen.userHome, 'file:///home/dev');
  }
});

test('a stopped project with a remembered folder still opens its off workspace', async (t) => {
  const { location, show } = browser(t);
  location.searchParams.set('folder', 'file:///workspace');
  const off = await show('shop', true);
  assert.deepEqual(off.workspace, { workspaceUri: 'vscode-userdata:/User/off/shop.code-workspace' });
});

test('a new display name updates the title button, window indicator and profiles without replacing the workspace', async (t) => {
  const { base, seen } = browser(t);
  const terminals = new EventTarget();
  let refreshed = 0;
  terminals.addEventListener('change', () => refreshed++);
  const editor = await openEditor({
    location: base, extensions: [], place: { command: 'open', tooltip: 'Container' },
    folder: { name: 'web', id: 'plain-container-a', uri: 'file:///root' },
    terminals: terminals as import('../overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts').TerminalPrograms,
  });
  const workspace = seen.workspaceProvider.workspace;
  editor.renamePlace('archive');
  assert.equal(seen.name, 'archive');
  assert.equal(seen.windowIndicator.label, 'archive');
  assert.equal(refreshed, 1);
  assert.equal(seen.workspaceProvider.workspace, workspace);
  assert.equal(workspace.id, 'plain-container-a');
});
