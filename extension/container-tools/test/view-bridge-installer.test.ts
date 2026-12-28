// Real ViewHost messages with a stand-in for VS Code's command transport.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type * as vscode from 'vscode';
import type { FromView, ToView } from '../../../desktop/src/protocol.ts';

const hooks = registerHooks({
  resolve: (id, context, next) => id === 'vscode'
    ? { url: 'data:text/javascript,export const window = {}, commands = {}, Uri = {joinPath: (_, path) => path};', shortCircuit: true }
    : next(id, context),
});
const editor = await import('vscode');
const { ViewHost } = await import('../src/view-host.ts');
hooks.deregister();

test('only Settings and Bridge can ask the editor to download an installer', async () => {
  const commands: unknown[] = [];
  let receive!: (message: FromView) => void;
  const replies: ToView[] = [];
  const disposable = () => ({ dispose() {} });
  Object.assign(editor.window, {
    registerWebviewPanelSerializer: disposable,
    onDidChangeWindowState: disposable,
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
  Object.assign(editor.commands, {
    async executeCommand(...args: unknown[]) {
      commands.push(JSON.parse(JSON.stringify(args)));
      return { targets: ['macos'] };
    },
  });
  const host = new ViewHost({} as vscode.Uri, { request: async () => assert.fail('unexpected request') },
    { get() {} } as unknown as vscode.Memento, undefined, () => assert.fail('unexpected action'));
  for (const view of ['settings', 'bridge', 'containers'] as const) {
    host.register(view, { view, params: {} });
    receive({ type: 'ask', id: 1, question: 'bridgeInstaller', with: {} });
    receive({ type: 'ask', id: 2, question: 'bridgeInstaller', with: { download: 'macos' } });
    await Promise.resolve();
    const supported = view !== 'containers';
    assert.deepEqual(commands.splice(0), supported ? [['_cauldron.bridgeInstaller'], ['_cauldron.bridgeInstaller', 'macos']] : []);
    assert.deepEqual(replies.splice(0), [1, 2].map(id => ({ type: 'answer', id, answer: supported ? { targets: ['macos'] } : undefined })));
  }
  host.dispose();
});
