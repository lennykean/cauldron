// Real view messages and project checks with stand-ins for VS Code and the running engine.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Environment } from '@cauldron/api-client';
import type * as vscode from 'vscode';
import type { Clients, Place } from '../place.ts';
import { HERE, shellOf } from '../terminals/addresses.ts';
import type { FromView, Shown, ToView } from '../../../desktop/src/protocol.ts';

const hooks = registerHooks({
  resolve: (id, context, next) => id === 'vscode'
    ? { url: 'data:text/javascript,export const window = {}, commands = {}, workspace = {}, Uri = {joinPath: (_, path) => path};', shortCircuit: true }
    : next(id, context),
});
const editor = await import('vscode');
const { OpenEnvironment } = await import('../src/environment.ts');
const { ViewHost } = await import('../src/view-host.ts');
hooks.deregister();

const container = 'shop-dev-id';
const folder = '/workspaces/shop';
const root = { uri: { scheme: 'file', path: folder, authority: '' } };
const preview: Shown = { view: 'preview', params: { project: 'shop', address: 'http://localhost:8000' } };

function open(view: Shown = preview) {
  const start: Environment['start'] = [{ name: null, command: 'sh serve.sh', from: '.cauldron' }];
  const project = { name: 'shop', container, folder, state: 'running', used: 9, configuration: '.cauldron', start };
  const labels: Record<string, string> = { 'cauldron.environment': 'shop' };
  const commands: unknown[] = [];
  const terminals: vscode.TerminalOptions[] = [];
  const errors: string[] = [];
  let receive!: (message: FromView) => void;
  const replies: ToView[] = [];
  const disposable = () => ({ dispose() {} });
  Object.assign(editor.workspace, { isTrusted: true, workspaceFolders: [root] });
  Object.assign(editor.commands, { async executeCommand(...args: unknown[]) { commands.push(args); } });
  Object.assign(editor.window, {
    createTerminal: (options: vscode.TerminalOptions) => ({ show: () => terminals.push(options) }),
    registerWebviewPanelSerializer: disposable,
    onDidChangeWindowState: disposable,
    showErrorMessage: (text: string) => errors.push(text),
    registerWebviewViewProvider(_id: string, provider: vscode.WebviewViewProvider) {
      const webview = {
        options: {}, asWebviewUri: (uri: string) => uri,
        onDidReceiveMessage(send: typeof receive) { receive = send; },
        postMessage(message: ToView) { replies.push(message); },
      };
      provider.resolveWebviewView({ webview, onDidChangeVisibility: disposable, onDidDispose: disposable } as unknown as vscode.WebviewView, { state: undefined }, {} as vscode.CancellationToken);
      return disposable();
    },
  });
  const host = new ViewHost({} as vscode.Uri, { request: async () => assert.fail('unexpected request') },
    { get() {} } as unknown as vscode.Memento, undefined, () => assert.fail('unexpected action'));
  host.environment = 'shop';
  const environments = { list: async () => [project] };
  const clients = {
    cauldron: { environments },
    docker: { containers: { inspect: async () => ({ Id: container, Config: { Labels: labels }, State: { Status: project.state } }) } },
  } as unknown as Clients;
  const place: Place = { name: 'shop', container, folder, containerName: 'shop-dev', isEnvironment: true, home: '/home/sam', isOff: false };
  const here = new OpenEnvironment(clients, place, { container, user: 'sam', runAs: '1001', env: { COLOR: 'red' }, home: place.home, shell: '/bin/ash' }, true);
  host.preview = { ...clients, environment: Promise.resolve(here) };
  host.register(view.view, view);
  return {
    project, labels, commands, terminals, errors, environments, receive, replies,
    async ask(id = container) {
      receive({ type: 'ask', question: 'previewTasks', with: { container: id }, id: 1 });
      await setImmediate();
      const reply = replies.shift();
      assert.equal(reply?.type, 'answer');
      return reply.answer as { startup?: string } | undefined;
    },
    async shell(id = container) {
      receive({ type: 'do', action: 'terminal', container: id });
      await setImmediate();
    },
    async run(startup?: string, id = container) {
      receive({ type: 'do', action: 'task', container: id, startup });
      await setImmediate();
    },
  };
}

test('Preview opens VS Code task Quick Access without invoking the skippable Run Task command', async () => {
  const { ask, run, project, commands, terminals } = open();
  project.start = [];
  assert.deepEqual(await ask(), {});
  assert.deepEqual(commands, []);
  await run();
  assert.deepEqual(commands, [['workbench.action.quickOpen', 'task ']]);
  assert.deepEqual(terminals, []);
});

test('one explicit dev.run starts on request in its own project terminal', async () => {
  const { ask, run, commands, terminals } = open();
  const choice = await ask();
  assert.ok(choice?.startup);
  assert.doesNotMatch(choice.startup, /serve/);
  assert.deepEqual(terminals, []);
  await run(choice.startup);
  assert.deepEqual(commands, []);
  assert.equal(terminals.length, 1);
  assert.match(JSON.stringify(terminals[0]), /sh serve\.sh/);
});

test('a project with an inferred image can repeat dev.run but not an identical replacement hook', async () => {
  const { ask, run, project, terminals, errors } = open();
  project.configuration = 'package.json';
  const command = project.start[0]!;
  const choice = await ask();
  assert.ok(choice?.startup);
  await run(choice.startup);
  assert.equal(terminals.length, 1);
  command.from = '.devcontainer.json';
  await run(choice.startup);
  assert.deepEqual(errors, ['Startup task changed.']);
  assert.equal(terminals.length, 1);
  assert.deepEqual(await ask(), {});
  command.from = '.cauldron';
  assert.ok((await ask())?.startup);
});

test('a .cauldron image setting cannot identify a hook or a legacy startup command', async () => {
  const { ask, project } = open();
  const command = project.start[0]!;
  for (const from of ['.devcontainer/devcontainer.json', 'devcontainer.metadata']) {
    command.from = from;
    assert.deepEqual(await ask(), {});
  }
  delete command.from;
  assert.deepEqual(await ask(), {});
});

test('a lifecycle hook, multiple startup commands or an ambiguous image use the picker', async () => {
  const { ask, project, labels } = open();
  project.configuration = '.devcontainer/devcontainer.json';
  project.start[0]!.from = project.configuration;
  assert.deepEqual(await ask(), {});
  project.configuration = '.cauldron';
  project.start[0]!.from = project.configuration;
  project.start.push({ name: null, command: 'sh worker.sh' });
  assert.deepEqual(await ask(), {});
  project.start.pop();
  labels['devcontainer.metadata'] = '{"postAttachCommand":"sh attach.sh"}';
  assert.deepEqual(await ask(), {});
});

test('no task for another view, project, container, workspace or untrusted folder', async () => {
  for (const view of [{ view: 'containers', params: {} }, { ...preview, params: { ...preview.params, project: 'other' } }] as Shown[]) {
    assert.equal(await open(view).ask(), undefined);
  }
  const { ask, run, terminals, commands, errors, project } = open();
  const choice = await ask();
  assert.ok(choice?.startup);
  assert.equal(await ask('other'), undefined);
  await run(undefined, 'other');
  for (const workspaceFolders of [[], [root, root], [{ uri: { ...root.uri, path: '/other' } }], [{ uri: { ...root.uri, scheme: 'volume' } }]]) {
    Object.assign(editor.workspace, { workspaceFolders });
    assert.equal(await ask(), undefined);
    await run();
  }
  Object.assign(editor.workspace, { workspaceFolders: [root], isTrusted: false });
  assert.equal(await ask(), undefined);
  await run(choice.startup);
  Object.assign(editor.workspace, { isTrusted: true });
  project.state = 'exited';
  assert.equal(await ask(), undefined);
  await run();
  assert.equal(errors.length, 7);
  assert.deepEqual(terminals, []);
  assert.deepEqual(commands, []);
});

test('a supplied command, changed startup or restarted environment cannot launch', async () => {
  const { ask, run, terminals, commands, errors, project } = open();
  const choice = await ask();
  assert.ok(choice?.startup);
  await run('sh something-else.sh');
  project.start[0]!.command = 'sh changed.sh';
  await run(choice.startup);
  project.start[0]!.command = 'sh serve.sh';
  project.used++;
  await run(choice.startup);
  assert.equal(errors.length, 3);
  assert.deepEqual(terminals, []);
  assert.deepEqual(commands, []);
});

test('Open Terminal uses the active project profile and folder and refuses a stale target', async () => {
  const { shell, project, terminals, commands, errors } = open();
  await shell();
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0]!.shellPath, shellOf(HERE));
  assert.equal(terminals[0]!.cwd, folder);
  assert.deepEqual(terminals[0]!.shellArgs, []);
  await shell('other');
  project.state = 'exited';
  await shell();
  assert.equal(terminals.length, 1);
  assert.deepEqual(commands, []);
  assert.deepEqual(errors, ['Environment unavailable.', 'Environment unavailable.']);
});

test('a late offer cannot replace the key from the most recent Preview request', async () => {
  const { environments, ask, receive, replies, run, terminals, errors } = open();
  const first = Promise.withResolvers<void>();
  const list = environments.list;
  environments.list = async () => {
    environments.list = list;
    await first.promise;
    return list();
  };
  receive({ type: 'ask', question: 'previewTasks', with: { container }, id: 2 });
  await setImmediate();
  const choice = await ask();
  assert.ok(choice?.startup);
  first.resolve();
  await setImmediate();
  assert.deepEqual(replies, [{ type: 'answer', id: 2, answer: undefined }]);
  await run(choice.startup);
  assert.deepEqual(errors, []);
  assert.equal(terminals.length, 1);
});
