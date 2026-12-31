import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { ApiError, CauldronClient, DockerClient, type Connection } from '../../extension/api-client/src/index.ts';
import type { PlaceFiles } from '../../extension/container-tools/src/files.ts';
import type { ContainerEditorOptions } from '../../extension/container-tools/page.ts';
import type { EngineLink } from '../web/engine.ts';
import { nativeDrafts } from './native-drafts.ts';
import type { Tab } from '../web/tab.ts';

// Run the real page, tab and place lookup. The workbench, browser and engine replies are stand-ins.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: 'mock:vscode', shortCircuit: true };
    if (specifier === '@cauldron/shared') return next(new URL('../../extension/shared/src/index.ts', import.meta.url).href, context);
    if (specifier === '@cauldron/api-client') return next(new URL('../../extension/api-client/src/index.ts', import.meta.url).href, context);
    return next(specifier, context);
  },
  load(url, context, next) {
    const module = (source: string) => ({ format: 'module' as const, source, shortCircuit: true });
    if (url === 'mock:vscode') return module(`
      export class EventEmitter { fire() {} dispose() {} }
      export const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 };
      export const FileType = { File: 1 };
      export class FileSystemError extends Error { static Unavailable(reason) { return new FileSystemError(reason); } }
    `);
    if (url.endsWith('.css')) return module('');
    if (url.endsWith('/extension/container-tools/page.ts')) return module('export const openContainerEditor = options => globalThis.startWorkbench(options)');
    if (url.endsWith('/extension/logins/src/index.ts')) return module('export class OpenQuestions {} export function showLoginQuestions() {}');
    return next(url, context);
  },
});
const { openEditorPage } = await import('../web/page.ts');
const { askForUnsaved } = await import('../../extension/container-tools/unsaved.ts');
const { findPlace, wantedIn } = await import('../../extension/container-tools/place.ts');
const { RESTART } = await import('../../extension/container-tools/project.ts');
const { PlaceFileSystemProvider } = await import('../../extension/container-tools/src/fs-provider.ts');
const { workIn } = await import('../../extension/container-tools/src/folders.ts');
hooks.deregister();

async function open(t: TestContext, search: string, workContainer: string | null = 'shop-dev', off = false, pause?: 'tools' | 'mount') {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const project = { name: 'shop', container: workContainer ? 'old-id' : null, volume: 'shop', folder: '/app', variables: {}, containers: [], state: off ? 'stopped' : 'running', off, userEnvProbe: 'none' };
  let web = 'web-id';
  let waitForWeb: Promise<void> | undefined;
  const docker = new DockerClient({} as Connection);
  const cauldron = new CauldronClient({} as Connection);
  t.mock.method(Object.getPrototypeOf(docker.containers), 'inspect', async (id: string) => {
    if (pause && (id === pause || id === pause + '-id')) return { Id: pause + '-id', Name: '/' + pause, Config: {}, State: { Running: true } };
    if (id === 'web') await waitForWeb;
    if (id === 'web' || id === web) return { Id: web, Name: '/web', Config: {}, State: { Running: true } };
    if (id === 'archive' || id === 'web-id') return { Id: 'web-id', Name: '/archive', Config: {}, State: { Running: true } };
    if (id === 'shop' || id === 'plain-id') return { Id: 'plain-id', Name: '/shop', Config: { WorkingDir: '/app' }, State: { Running: true } };
    if (id === 'shop-dev' && id !== workContainer) return { Id: 'other-id', Name: '/shop-dev', Config: {}, State: { Running: true } };
    if (id !== project.container && id !== workContainer) throw new Error('No such container: ' + id);
    const Labels = { 'cauldron.environment': project.name, 'cauldron.environment.folder': project.folder };
    return { Id: project.container, Name: '/' + workContainer, Config: { Labels }, State: { Running: true } };
  });
  const listeners = new Set<ReadableStreamDefaultController<(typeof project)[]>>();
  t.mock.method(Object.getPrototypeOf(cauldron.environments), 'followList', () => {
    let listener: ReadableStreamDefaultController<(typeof project)[]>;
    return new ReadableStream({
      start(controller) {
        listener = controller;
        listeners.add(controller);
        controller.enqueue([structuredClone(project)]);
      },
      cancel() { listeners.delete(listener); },
    });
  });
  const changeProject = async (changed: Partial<typeof project>) => {
    Object.assign(project, changed);
    for (const listener of listeners) listener.enqueue([structuredClone(project)]);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  t.mock.method(Object.getPrototypeOf(cauldron.files), 'list', async () => []);
  t.mock.method(Object.getPrototypeOf(cauldron.files), 'read', async () => new Uint8Array());
  const renamed = Promise.withResolvers<void>();
  t.mock.method(docker.constructor.prototype, 'events', async function* ({ filters }: { filters: { event: string[]; container: string[] } }) {
    if (!filters.container.includes('web-id') || !filters.event.includes('rename')) return;
    await renamed.promise;
    yield { Action: 'rename' };
  });

  const address = new URL('https://example.invalid/' + search + '#view');
  const change = (target: URL) => (_state: unknown, _title: string, url: string) => { target.href = new URL(url, target).href; };
  const history = { pushState: change(address), replaceState: change(address) };
  const events = new EventTarget();
  const frame = { location: new URL(address), document: { title: 'shop' }, focus() {}, addEventListener: events.addEventListener.bind(events) };
  Object.assign(frame, { history: { replaceState: change(frame.location) } });
  const frames: string[] = [];
  const windows: Window[] = [];
  interface Notice { role?: string; children: { textContent?: string; hidden?: boolean; onclick?: () => void }[] }
  const notices = new Set<Notice>();
  const messages: string[] = [];
  const names: string[] = [];
  const document = {
    title: 'Cauldron', body: { inert: false, append: (notice: Notice) => notices.add(notice) },
    documentElement: { append(element: { src: string; contentWindow: Window }) {
      frames.push(element.src);
      windows.push(element.contentWindow);
    } },
    createElement: (tag: string) => ({
      contentWindow: frames.length ? { ...frame } : frame, classList: { toggle() {} },
      children: [] as Notice['children'],
      append(...children: Notice['children']) { this.children.push(...children); },
      remove() {
        notices.delete(this);
        if (tag === 'iframe' && this.contentWindow === frame) events.dispatchEvent(new Event('pagehide'));
      },
    }),
    querySelector: (selector: string) => selector === 'iframe.webview.ready' ? {} : null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  };
  Object.assign(frame.document, document);
  const outer = { document, focus() {}, cauldronTab: undefined as Tab | undefined };
  let options!: ContainerEditorOptions;
  const commands = { executeCommand: async (_id: string, ..._args: unknown[]): Promise<unknown> => [] };
  const mount = Promise.withResolvers<void>();
  const channels = new Set<BroadcastChannel>();
  class Channel extends BroadcastChannel {
    constructor(name: string) { super(name); channels.add(this); }
  }
  const globals = {
    window: outer, parent: outer, document, history, location: address, addEventListener() {},
    MutationObserver: class { observe() {} }, BroadcastChannel: pause ? Channel : class {},
    async startWorkbench(editor: ContainerEditorOptions) {
      options = editor;
      await editor.place;
      if (pause === 'mount') await mount.promise;
      if (pause !== 'tools') void editor.onToolsReady!([], true);
      return { commands, renamePlace: (name: string) => names.push(name), window: { showInformationMessage: (text: string) => messages.push(text) } };
    },
  };
  const previous = new Map([...Object.keys(globals), 'editor'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    for (const channel of channels) channel.close();
    port1.close();
    port2.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, globals);
  const start = () => openEditorPage({
    openEngine: () => ({ connect: () => port1 } as EngineLink),
    about: () => ({ confirmClose: true }), useProxy() {},
  });
  await start();
  Object.assign(globalThis, { window: frame });
  const opening = start();
  if (pause) await new Promise<void>((resolve) => setImmediate(resolve));
  else await opening;
  const finish = async () => {
    mount.resolve();
    if (pause === 'tools') void options.onToolsReady!([], true);
    await opening;
  };
  const resolve = (url: string) => findPlace({ docker, cauldron }, wantedIn(new URL(url, address).search)!);
  const reopenFrame = async (search: string) => {
    frame.location.search = search;
    Object.assign(globalThis, { location: frame.location });
    await start();
    Object.assign(globalThis, { location: address });
  };
  const rename = () => { web = 'other-web-id'; };
  const delayLookup = (wait: Promise<void>) => { waitForWeb = wait; };
  return { tab: outer.cauldronTab!, options, frame, frames, windows, address, project, resolve, commands, reopenFrame, changeProject, rename, delayLookup, messages, notices, names, renamed, finish };
}

test('an older plain-container draft offers recovery once when the editor is visible', async t => {
  t.after(() => { sessionStorage.removeItem('cauldron-older-drafts:cauldron'); });
  const key = '/User/Backups/container-web/file/-3ec8f5e7';
  const draft = new TextEncoder().encode('file:///root/note {"typeId":""}\nunsaved');
  nativeDrafts(t, new Map([[key, draft]]));
  const { messages, reopenFrame } = await open(t, '?container=web');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(messages, ['Older container drafts available.']);
  await reopenFrame('?container=web');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(messages, ['Older container drafts available.']);
});

test('a failed draft check leaves a visible editor with a retry notice', async t => {
  t.after(() => { sessionStorage.removeItem('cauldron-older-drafts:cauldron'); });
  nativeDrafts(t, new Map());
  t.mock.method(indexedDB, 'databases', async () => { throw new Error('Browser storage unavailable'); });
  t.mock.method(console, 'warn', () => {});
  const { messages, frame, tab } = await open(t, '?container=web');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(tab.shows(frame as unknown as Window));
  assert.deepEqual(messages, ['Older draft check failed.']);
});

test('the work container link and the project picker keep one mounted workbench across a rebuild', async (t) => {
  const { tab, options, frame, frames, address, project, resolve } = await open(t, '?stand-ins&container=old-id');
  const here = await options.place;
  assert.equal(here?.name, 'shop');
  await tab.go({ environment: 'shop' });
  await tab.go({ container: 'shop-dev' });
  await tab.go({ container: 'old-id' });
  assert.equal(frames.length, 1, 'switching aliases would leave edits behind in another frame');
  assert.equal(address.search, '?stand-ins&project=shop');
  assert.equal(frame.location.search, address.search);
  assert.equal(address.hash, '#view');
  project.container = 'replacement-id';
  assert.equal((await resolve(address.href)).container, project.container);
  await tab.go({ container: 'shop' });
  assert.equal(frames.length, 2, 'a plain container named like the project still has its own frame');
  assert.equal((await resolve(frames[1]!)).isEnvironment, false);
});

test('a changed project folder reopens by project after the original container is gone', async (t) => {
  const { options, frames, project, resolve } = await open(t, '?container=old-id');
  project.container = 'replacement-id';
  project.folder = '/workspace';
  await options.look();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(frames.length, 2);
  assert.equal((await resolve(frames[1]!)).folder, '/workspace');
});

test('a plain container link stays independent of an environment with the same name', async (t) => {
  const { tab, options, frames, frame, address, resolve } = await open(t, '?container=shop');
  assert.equal((await options.place)?.isEnvironment, false);
  assert.equal(address.search, '?container=plain-id');
  assert.equal(frame.location.search, address.search);
  assert.equal((await resolve(address.href)).container, 'plain-id');
  await tab.go({ environment: 'shop' });
  assert.equal(frames.length, 2);
  assert.equal(frames[1], '/?project=shop#view');
});

test('a folder is local to the project that opened it, including when switching to Home', async (t) => {
  const { tab, frames, address } = await open(t, '?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  await tab.go({ environment: 'blog' });
  assert.equal(frames[1], '/?stand-ins&project=blog#view');
  await tab.go({});
  assert.equal(frames[2], '/?stand-ins#view');
  await tab.go({ container: 'shop' });
  assert.equal(frames[3], '/?stand-ins&container=shop#view');
  await tab.go({ environment: 'shop' });
  assert.equal(frames.length, 4, 'the edited project still has its original frame');
  assert.equal(address.searchParams.get('folder'), 'file:///workspace');
});

test('files of other places open in Cauldron itself, in the same tab', async (t) => {
  const { tab, frames, windows, address } = await open(t, '?stand-ins&project=shop');
  const shown: string[] = [];
  await tab.go({ files: 'container://web-id/etc' });
  assert.equal(frames[1], '/?stand-ins#view');
  assert.equal(address.search, '?stand-ins&project=shop', 'the project stays until there is something to see');
  tab.ready(windows[1]!);
  assert.equal(address.search, '?stand-ins');
  tab.acceptFiles(windows[1]!, (files) => shown.push(files));
  assert.deepEqual(shown, ['container://web-id/etc']);
  await tab.go({ environment: 'shop' });
  await tab.go({ files: 'volume:/cache' });
  assert.deepEqual(shown, ['container://web-id/etc', 'volume:/cache']);
  assert.equal(frames.length, 2, 'both places keep their frames');
});

test('files that nobody waits for any more do not open later', async (t) => {
  const { tab, windows } = await open(t, '?project=shop');
  const shown: string[] = [];
  await tab.go({ files: 'volume:/cache' });
  await tab.go({ environment: 'shop' });
  await tab.go({});
  tab.ready(windows.at(-1)!);
  tab.acceptFiles(windows.at(-1)!, (files) => shown.push(files));
  assert.deepEqual(shown, []);
});

test('Open New Tab keeps the files that somebody waits for, and Back gives them up', async (t) => {
  const { tab, windows, notices, frame } = await open(t, '?project=shop');
  const opened: string[] = [];
  const before = Object.getOwnPropertyDescriptor(globalThis, 'open');
  Object.assign(globalThis, { open: (address: string) => opened.push(address) });
  t.after(() => before ? Object.defineProperty(globalThis, 'open', before) : Reflect.deleteProperty(globalThis, 'open'));
  await tab.go({ files: 'volume:/cache' });
  t.mock.timers.tick(12_000);
  [...notices][0]!.children.find(({ textContent }) => textContent === 'Open New Tab')!.onclick!();
  assert.deepEqual(opened, ['/?files=volume%3A%2Fcache#view']);

  const shown: string[] = [];
  await tab.go({ files: 'volume:/cache' });
  tab.giveUp(frame as unknown as Window);
  tab.ready(windows.at(-1)!);
  tab.acceptFiles(windows.at(-1)!, (files) => shown.push(files));
  assert.deepEqual(shown, []);
});

test('Open Folder in an existing frame survives both parent and frame reloads', async (t) => {
  const { tab, frame, frames, address, reopenFrame } = await open(t, '?stand-ins&project=shop');
  await reopenFrame('?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  assert.equal(address.searchParams.get('folder'), 'file:///workspace');
  tab.again(frame as unknown as Window);
  assert.equal(new URL(frames[1]!, address).searchParams.get('folder'), 'file:///workspace');
});

function nextBuild() {
  const rendered: { textContent: string; onclick?: () => void }[] = [];
  Object.assign(globalThis, { document: {
    ...document,
    querySelector: (selector: string) => selector === 'meta[name="build"]' ? { content: 'next' } : null,
    body: { replaceChildren(main: { children: typeof rendered }) { rendered.push(...main.children); } },
  } });
  return rendered;
}

test('Open Folder after an update offers an explicit reload without disarming the owner', async (t) => {
  const { tab, windows, address, reopenFrame, notices } = await open(t, '?stand-ins&project=shop');
  const rendered = nextBuild();
  const reload = t.mock.fn();
  const disarm = t.mock.method(tab, 'allowUnload');
  Object.assign(parent, { location: { reload } });
  await reopenFrame('?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  assert.ok(tab.shows(windows[0]!));
  assert.equal(notices.size, 0);
  assert.equal(address.search, '?stand-ins&project=shop');
  assert.deepEqual(rendered.map(part => part.textContent), ['Save work and reload Cauldron to update.', 'Reload Cauldron']);
  assert.equal(reload.mock.callCount(), 0);
  rendered[1]!.onclick!();
  assert.equal(reload.mock.callCount(), 1);
  assert.equal(disarm.mock.callCount(), 0);
});

test('Open Folder after an update can return to a mounted Home without reloading', async (t) => {
  const { tab, reopenFrame } = await open(t, '?stand-ins&project=shop');
  const go = t.mock.method(tab, 'go', async () => {});
  Object.assign(parent, { document: { querySelector: (selector: string) => selector === '.monaco-workbench' ? {} : null } });
  const rendered = nextBuild();
  await reopenFrame('?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  assert.equal(go.mock.callCount(), 0);
  rendered.find(part => part.textContent === 'Return to Cauldron')!.onclick!();
  assert.deepEqual(go.mock.calls[0]!.arguments, [{}]);
});

test('a direct project link can return to a sibling Home opened before the update', async (t) => {
  const { tab, windows, frames, address, reopenFrame } = await open(t, '?stand-ins&project=shop');
  await tab.go({});
  const home = windows[1]!;
  tab.ready(home);
  assert.ok(tab.shows(home));
  await tab.go({ environment: 'shop' });
  assert.ok(tab.shows(windows[0]!));
  const src = new URL(frames[1]!, address).href;
  const contentDocument = { URL: src, querySelector: (selector: string) => selector === '.monaco-workbench' ? {} : null };
  Object.assign(parent.document, {
    querySelectorAll: (selector: string) => selector === 'iframe.place' ? [{ src, contentDocument, contentWindow: home }] : [],
  });
  const rendered = nextBuild();
  await reopenFrame('?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  rendered.find(part => part.textContent === 'Return to Cauldron')!.onclick!();
  assert.ok(tab.shows(home));
  assert.equal(address.search, '?stand-ins');
  assert.equal(frames.length, 2);
});

test('a mounted project and an unmounted Home give no Return action', async (t) => {
  const { address, reopenFrame } = await open(t, '?stand-ins&project=shop');
  const other = new URL('?stand-ins&project=blog#view', address).href;
  const home = new URL('?stand-ins#view', address).href;
  Object.assign(parent.document, { querySelectorAll: () => [
    { src: other, contentDocument: { URL: other, querySelector: () => ({}) } },
    { src: home, contentDocument: { URL: home, querySelector: () => null } },
  ] });
  const rendered = nextBuild();
  await reopenFrame('?stand-ins&project=shop&folder=file%3A%2F%2F%2Fworkspace');
  assert.ok(!rendered.some(part => part.textContent === 'Return to Cauldron'));
});

for (const workContainer of [null, 'custom-dev']) {
  test('a project with ' + (workContainer ?? 'no container') + ' cannot claim a plain container named shop-dev', async (t) => {
    const { tab, frames, resolve } = await open(t, '?project=shop', workContainer);
    await tab.go({ container: 'shop-dev' });
    assert.equal(frames.length, 2);
    const other = await resolve(frames[1]!);
    assert.equal(other.isEnvironment, false);
    assert.equal(other.container, 'other-id');
  });
}

const selectedFolder = '?stand-ins&project=shop&folder=file%3A%2F%2F%2Fapp%2Fsrc';

test('accepting Reload after a move drops the old Open Folder selection', async (t) => {
  const { options, project, frames, commands, resolve } = await open(t, selectedFolder);
  const calls: string[] = [];
  commands.executeCommand = async (id) => {
    calls.push(id);
    if (id === '_editor.unsaved') return ['/app/src/dirty.ts'];
    if (id === '_cauldron.hasMoved') return true;
  };
  project.container = 'replacement-id';
  project.folder = '/workspace';
  await options.look();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['_editor.unsaved', '_cauldron.hasMoved', '_editor.keep']);
  assert.equal(frames[1], '/?stand-ins&project=shop#view');
  assert.equal((await resolve(frames[1]!)).folder, '/workspace');
});

for (const off of [false, true]) {
  test((off ? 'Start' : 'Stop') + ' keeps the selected folder when the project root stays put', async (t) => {
    const { changeProject, frames, address } = await open(t, selectedFolder, 'shop-dev', off);
    await changeProject({ off: !off, state: off ? 'running' : 'stopped' });
    t.mock.timers.tick(RESTART);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(frames.length, 2);
    assert.equal(new URL(frames[1]!, address).searchParams.get('folder'), 'file:///app/src');
  });
}

test('dismissing the move warning cannot write an old editor to the replacement container', async (t) => {
  const { options, commands, changeProject, project, frames } = await open(t, '?project=shop');
  const path = '/app/notes.txt';
  const contents = new Map([['replacement-id:' + path, 'unrelated']]);
  const files: Pick<PlaceFiles, 'stat' | 'writeFile'> = {
    async stat() { return { kind: 'file', symlink: false, ctime: 0, mtime: 0, size: 9 }; },
    async writeFile(place, target, content) {
      if (!('container' in place) || place.container !== project.container) throw new Error('Removed container');
      contents.set(place.container + ':' + target, new TextDecoder().decode(content));
    },
  };
  const provider = new PlaceFileSystemProvider(options.clients().cauldron, async () => files as PlaceFiles,
    { find: async () => undefined } as unknown as ConstructorParameters<typeof PlaceFileSystemProvider>[2]);
  t.after(() => { provider.dispose(); workIn(undefined); });
  const save = () => provider.writeFile({ scheme: 'file', path } as Parameters<typeof provider.writeFile>[0],
    new TextEncoder().encode('unsaved text'), { create: true, overwrite: true });

  // As at container-tools activation, the provider receives the current place from _cauldron.about.
  const activate = async () => {
    workIn(structuredClone(await options.place));
    await options.enter();
  };
  let asked = 0;
  commands.executeCommand = async (id) => {
    if (id === 'workbench.action.restartExtensionHost') await activate();
    if (id === '_editor.unsaved') return [path];
    if (id === '_cauldron.hasMoved') {
      asked++;
      return false;
    }
  };
  await activate();
  await changeProject({ container: 'replacement-id', folder: '/workspace' });
  assert.equal(asked, 1);
  assert.equal(frames.length, 1);
  const result = await save().then(() => 'saved', (error: Error) => error.message);
  assert.equal(contents.get('replacement-id:' + path), 'unrelated');
  assert.match(result, /Removed container/);
  assert.equal((await options.place)?.folder, '/app');
  // A later rebuild at the original root must reconnect the mounted editor.
  await changeProject({ container: 'back-id', folder: '/app' });
  await save();
  assert.equal(contents.get('back-id:' + path), 'unsaved text');
  assert.equal(frames.length, 1);
});

test('a delayed Reload answer cannot discard work after a newer rebuild restored the original root', async (t) => {
  const { options, commands, changeProject, frames } = await open(t, selectedFolder);
  const answer = Promise.withResolvers<boolean>();
  let asked = 0;
  commands.executeCommand = async (id) => {
    if (id === 'workbench.action.restartExtensionHost') await options.enter();
    if (id === '_editor.unsaved') return ['/app/src/code.ts'];
    if (id === '_cauldron.hasMoved') {
      asked++;
      return answer.promise;
    }
  };
  await options.enter();
  await changeProject({ container: 'replacement-id', folder: '/workspace' });
  await changeProject({});
  assert.equal(asked, 1);
  await changeProject({ container: 'back-id', folder: '/app' });
  answer.resolve(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(frames.length, 1);
  assert.equal((await options.place)?.container, 'back-id');
});

for (const link of ['web-id', 'web']) {
  test('after a rename, opening web from ' + link + ' follows its new owner and retains the first editor', async (t) => {
    const { tab, frames, windows, rename, resolve, address } = await open(t, '?container=' + link);
    await tab.go({ container: 'web' });
    assert.equal(frames.length, 1);
    rename();
    await tab.go({ container: 'web' });
    assert.equal(frames.length, 2);
    const second = await resolve(frames[1]!);
    assert.equal(second.container, 'other-web-id');
    tab.bind(windows[1]!, second, new URL(frames[1]!, address).search, async (name) => (await resolve('?container=' + name)).container!);
    tab.ready(windows[1]!);
    assert.ok(tab.shows(windows[1]!));
    await tab.go({ container: 'web-id' });
    assert.ok(tab.shows(windows[0]!));
    assert.equal((await resolve(address.href)).container, 'web-id');
    assert.equal(frames.length, 2);
  });
}

test('a slow name check cannot undo a later project selection', async (t) => {
  const { tab, frames, rename, delayLookup } = await open(t, '?container=web-id');
  rename();
  const waiting = Promise.withResolvers<void>();
  delayLookup(waiting.promise);
  const checking = tab.go({ container: 'web' });
  await tab.go({ environment: 'shop' });
  waiting.resolve();
  await checking;
  assert.equal(frames.length, 2);
  assert.equal(frames[1], '/?project=shop#view');
});

test('a renamed container survives reload by ID without asking for the old name again', async (t) => {
  const { tab, frames, windows, frame, rename, resolve, address } = await open(t, '?stand-ins&container=web&folder=file%3A%2F%2F%2Fapp%2Fsrc');
  rename();
  await tab.go({ container: 'other-web-id' });
  const second = await resolve(frames[1]!);
  assert.equal(second.container, 'other-web-id');
  tab.bind(windows[1]!, second, new URL(frames[1]!, address).search, async (name) => (await resolve('?container=' + name)).container!);
  tab.ready(windows[1]!);
  assert.ok(tab.shows(windows[1]!));
  await tab.go({ container: 'web-id' });
  assert.ok(tab.shows(windows[0]!));
  assert.equal(frames.length, 2);
  assert.equal((await resolve(address.href)).container, 'web-id');
  assert.equal((await resolve(frame.location.href)).container, 'web-id');
  assert.equal(address.searchParams.get('folder'), 'file:///app/src');
  assert.equal(address.searchParams.has('stand-ins'), true);
});

test('opening the new name after a rename returns to the original workbench and ID', async (t) => {
  const { tab, frames, windows, rename, resolve, address } = await open(t, '?container=web');
  rename();
  await tab.go({ container: 'archive' });
  const confirmed = await resolve(frames[1]!);
  assert.equal(confirmed.container, 'web-id');
  tab.bind(windows[1]!, confirmed, new URL(frames[1]!, address).search, async (name) => (await resolve('?container=' + name)).container!);
  tab.ready(windows[1]!);
  assert.ok(tab.shows(windows[0]!));
  assert.equal((await resolve(address.href)).container, 'web-id');
});

test('a missing container name reports once in the visible workbench and permits a retry', async (t) => {
  const { options, tab, frames, windows, rename, delayLookup, messages, address } = await open(t, '?container=web');
  const waiting = Promise.withResolvers<void>();
  delayLookup(waiting.promise);
  const checking = options.go({ container: 'web' });
  waiting.reject(new ApiError(404, 'No such container: web'));
  await checking;
  assert.deepEqual(messages, ['Container web not found.']);
  assert.ok(tab.shows(windows[0]!));
  assert.equal(address.search, '?container=web-id');
  assert.equal(frames.length, 1);
  delayLookup(Promise.resolve());
  rename();
  await options.go({ container: 'web' });
  assert.equal(frames[1], '/?container=other-web-id#view');
});

test('an inspection failure reports in the visible project and leaves details in the log', async (t) => {
  const { tab, options, windows, delayLookup, messages } = await open(t, '?container=web-id');
  const shown: string[] = [];
  await tab.go({ environment: 'shop' });
  tab.ready(windows[1]!, (message) => shown.push(message));
  const waiting = Promise.withResolvers<void>();
  const error = new Error('Connection closed');
  const warn = t.mock.method(console, 'warn', () => {});
  delayLookup(waiting.promise);
  const checking = options.go({ container: 'web' });
  waiting.reject(error);
  await checking;
  assert.deepEqual(messages, []);
  assert.deepEqual(shown, ['Cannot inspect container web.']);
  assert.deepEqual(warn.mock.calls[0]!.arguments, [error]);
  assert.ok(tab.shows(windows[1]!));
});

test('a failed name check after a later project selection cannot interrupt that selection', async (t) => {
  const { options, frames, delayLookup, messages } = await open(t, '?container=web-id');
  const waiting = Promise.withResolvers<void>();
  delayLookup(waiting.promise);
  const checking = options.go({ container: 'web' });
  await options.go({ environment: 'shop' });
  waiting.reject(new Error('Connection closed'));
  await checking;
  assert.deepEqual(messages, []);
  assert.equal(frames.length, 2);
  assert.equal(frames[1], '/?project=shop#view');
});

test('selecting a project twice preserves a build mismatch until Cancel', async (t) => {
  const { tab, notices, windows } = await open(t, '?container=web-id');
  await tab.go({ environment: 'shop' });
  Object.assign(globalThis, { window: windows[1] });
  nextBuild();
  await openEditorPage({
    openEngine: () => assert.fail('a frame from another build cannot use the engine'),
    about: () => ({ confirmClose: true }), useProxy() {},
  });
  await tab.go({ environment: 'shop' });
  t.mock.timers.tick(12_000);
  const [notice] = notices;
  assert.match(notice!.children[0]!.textContent!, /shop.*reload Cauldron/);
  notice!.children.find((part) => part.textContent === 'Cancel' && !part.hidden)!.onclick!();
  assert.equal(notices.size, 0);
  assert.ok(tab.shows(windows[0]!));
});

test('a delayed opening keeps one status with the actions available at each stage', async (t) => {
  const { tab, notices, windows } = await open(t, '?container=web-id');
  await tab.go({ environment: 'shop' });
  t.mock.timers.tick(600);
  assert.equal(notices.size, 1);
  const [notice] = notices;
  assert.equal(notice!.role, 'status');
  const visible = () => notice!.children.filter((part) => !part.hidden).map((part) => part.textContent);
  assert.deepEqual(visible(), ['Opening shop…']);
  t.mock.timers.tick(11_400);
  assert.equal(notices.size, 1);
  assert.deepEqual(visible(), ['Opening shop…', 'Try Again', 'Open New Tab', 'Cancel']);
  tab.opened(windows[1]!);
  assert.deepEqual(visible(), ['Opening shop…', 'Show', 'Try Again', 'Open New Tab', 'Cancel']);
  tab.ready(windows[1]!);
  assert.equal(notices.size, 0);
});

for (const show of [true, false]) {
  test(show ? 'Show keeps the mounted editor across switches while tools load' : 'a never-shown editor is still released on switch', async (t) => {
    const { tab, notices, windows, frames } = await open(t, '?container=web-id');
    await tab.go({ environment: 'shop' });
    tab.opened(windows[1]!);
    if (show) {
      t.mock.timers.tick(12_000);
      const [notice] = notices;
      const button = notice!.children.find((part) => part.textContent === 'Show' && !part.hidden);
      button!.onclick!();
      assert.ok(tab.shows(windows[1]!));
    }
    await tab.go({ container: 'web-id' });
    assert.ok(tab.shows(windows[0]!));
    await tab.go({ environment: 'shop' });
    assert.equal(frames.length, show ? 2 : 3);
    assert.equal(tab.shows(windows[1]!), show);
  });
}

test('a rename updates the visible container and terminal profile in place before the old name is reused', async (t) => {
  const { tab, options, frames, windows, address, names, renamed, rename, resolve } = await open(t, '?container=web');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const here = await options.place;
  rename();
  renamed.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(here?.name, 'archive');
  assert.equal(here?.containerName, 'archive');
  assert.equal(here?.container, 'web-id');
  assert.deepEqual(names, ['archive']);
  await tab.go({ container: 'archive' });
  assert.equal(frames.length, 1);
  assert.ok(tab.shows(windows[0]!));
  assert.equal(address.search, '?container=web-id');
  await tab.go({ container: 'web' });
  assert.equal((await resolve(frames[1]!)).container, 'other-web-id');
});

test('an editor shown before tools are ready answers Stop once before and after activation', async (t) => {
  const { tab, commands, notices, windows, finish } = await open(t, '?container=tools', null, false, 'tools');
  t.mock.timers.tick(12_000);
  const [notice] = notices;
  notice!.children.find((part) => part.textContent === 'Show' && !part.hidden)!.onclick!();
  assert.ok(tab.shows(windows[0]!));
  let calls = 0;
  commands.executeCommand = async (id) => {
    assert.equal(id, '_editor.unsaved');
    calls++;
    return ['Untitled-1'];
  };
  await tab.go({ environment: 'shop' });
  tab.ready(windows[1]!);
  const target = { name: 'old-name', container: 'tools-id', isEnvironment: false };
  const expected = { windows: 1, silent: 0, files: ['Untitled-1'] };
  const early = await askForUnsaved(target);
  await finish();
  assert.deepEqual(early, expected);
  assert.deepEqual(await askForUnsaved(target), expected);
  assert.equal(calls, 2);
});

test('a canceled frame cannot register after its delayed workbench mounts', async (t) => {
  const { tab, finish } = await open(t, '?container=mount', null, false, 'mount');
  await tab.go({ environment: 'shop' });
  await finish();
  assert.deepEqual(await askForUnsaved({ name: 'mount', container: 'mount-id', isEnvironment: false }), { windows: 0, silent: 0, files: [] });
});
