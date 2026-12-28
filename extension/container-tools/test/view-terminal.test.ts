// Real view messages and action handler, with a stand-in for the editor.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type * as vscode from 'vscode';
import type { FromView, ToView } from '../../../desktop/src/protocol.ts';
import { OWN, shellOf, useKey } from '../terminals/addresses.ts';

const hooks = registerHooks({
  resolve: (id, context, next) => id === 'vscode'
    ? { url: 'data:text/javascript,export const window = {}, commands = {}, Uri = {joinPath: (_, path) => path};', shortCircuit: true }
    : next(id, context),
});
const editor = await import('vscode');
const { ViewHost } = await import('../src/view-host.ts');
const { perform } = await import('../src/actions.ts');
hooks.deregister();

test('only Home offers Open Terminal, and only Run starts commands in a fresh Cauldron shell', () => {
  useKey('fixture');
  for (const enabled of [false, true]) {
    const opened: unknown[] = [];
    const commands: unknown[] = [];
    Object.assign(editor.commands, { executeCommand: (...args: unknown[]) => commands.push(args) });
    let receive!: (message: FromView) => void;
    let shown!: ToView;
    const disposable = () => ({ dispose() {} });
    Object.assign(editor.window, {
      registerWebviewPanelSerializer: disposable,
      onDidChangeWindowState: disposable,
      registerWebviewViewProvider(_id: string, provider: vscode.WebviewViewProvider) {
        const webview = {
          options: {}, asWebviewUri: (uri: string) => uri,
          onDidReceiveMessage(send: typeof receive) { receive = send; },
          postMessage(message: ToView) { shown = message; },
        };
        provider.resolveWebviewView({ webview, onDidChangeVisibility: disposable, onDidDispose: disposable } as unknown as vscode.WebviewView, { state: undefined }, {} as vscode.CancellationToken);
        return disposable();
      },
      activeTerminal: { sendText: () => opened.push('existing') },
      createTerminal(options: vscode.TerminalOptions) {
        opened.push(options);
        return { show() {}, sendText: (text: string, run: boolean) => opened.push([text, run]) };
      },
    });
    const host = new ViewHost({} as vscode.Uri, { request: async () => assert.fail('unexpected request') },
      { get() {} } as unknown as vscode.Memento, undefined, (action) => void perform(action, {} as Parameters<typeof perform>[1]), enabled);
    for (const view of ['containers', 'run'] as const) {
      host.register(view, { view, params: {} });
      receive({ type: 'ready' });
      assert.equal(shown.type, 'show');
      assert.equal(shown.canStartInTerminal, enabled && view === 'run');
      assert.equal(shown.canOpenTerminal, enabled && view === 'containers' ? true : undefined);
      if (shown.canOpenTerminal) {
        receive({ type: 'do', action: 'terminal' });
        assert.deepEqual(commands, [['cauldron.newTerminal']]);
        host.environment = 'project';
        receive({ type: 'ready' });
        assert.equal(shown.canOpenTerminal, undefined);
        host.environment = undefined;
      }
      if (!shown.canStartInTerminal) continue;
      const command = 'cauldron start -ai ' + 'ab'.repeat(32);
      receive({ type: 'do', action: 'type', runs: true, command });
      assert.deepEqual(opened, [{ shellPath: shellOf(OWN) }, [command, true]]);
    }
    host.dispose();
  }
});
