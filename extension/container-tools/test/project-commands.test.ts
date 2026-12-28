// The built-in extension and the real watcher, with a stand-in for VS Code and its page commands.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Clients } from '../place.ts';
import type { OpenEnvironment } from '../src/environment.ts';

const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === 'vscode'
    ? { url: 'data:text/javascript,export const commands = {}, window = {};', shortCircuit: true }
    : next(specifier, context),
});
const vscode = await import('vscode');
const { runWhenReady } = await import('../src/run.ts');
hooks.deregister();

const web = { name: 'web', command: 'sh web.sh' };
const api = { name: 'api', command: ['sh', 'sally\'s script'] };
const project = { name: 'shop', container: 'shop-1', used: 9, start: [web, api], off: null };

async function open(options: { pageRetry?: boolean; failFirst?: boolean; taken?: boolean; changed?: 'project' | 'command'; restart?: boolean; engineEnds?: boolean; close?: 'unopened' | 'event' | 'status' }) {
  const messages: string[] = [];
  const opened: string[] = [];
  const prepared: string[] = [];
  const launches: { command: string; args: string[] }[] = [];
  const results: boolean[] = [];
  const waiting = Promise.withResolvers<{ reason: string; lines: string } | null>();
  let webTerminal: unknown;
  let listeners = 0;
  let watches = 0;
  let claims = 0;
  const clients = {
    cauldron: {
      environments: {
        async *followList() {
          if (++watches === 1 && options.failFirst) throw new Error('List unavailable');
          yield [project];
          if (options.restart) {
            await setImmediate();
            yield [{ ...project, used: 11 }];
          }
          if (options.engineEnds && watches === 1) throw new TypeError('network error');
        },
        list: async () => [{ ...project, used: options.changed === 'project' ? 11 : 9, start: options.changed === 'command' ? [api] : project.start }],
      },
    },
  } as unknown as Clients;
  const environment = {
    name: project.name, container: project.container,
    openTerminal({ name, command, args }: { name: string; command: string; args: string[] }) {
      opened.push(name);
      launches.push({ command, args });
      if (options.failFirst && opened.length === 1) throw new Error('No terminal');
      const tab = {
        exitStatus: name === 'web' && options.close === 'status' ? { code: 7 } : undefined,
        dispose() {
          if (options.restart) throw new Error('No such terminal');
          assert.fail('A retry must not close an open terminal.');
        },
      };
      if (name === 'web') webTerminal = tab;
      return tab;
    },
  } as unknown as OpenEnvironment;
  Object.assign(vscode.commands, {
    async executeCommand(id: string, value: string, started: boolean) {
      if (id === '_cauldron.claim') {
        if (++claims === 1 && options.failFirst) throw new Error('Claim unavailable');
        return !options.taken;
      }
      if (id === '_cauldron.prepareRun') {
        prepared.push(value);
        return String(prepared.length);
      }
      assert.equal(id, '_cauldron.runResult');
      results.push(started);
      if (options.close && value === '1') {
        if (started) return waiting.promise;
        // The process already exited 7. Its answer arrives after VS Code has closed the terminal.
        waiting.resolve(options.close === 'unopened' ? null : { reason: 'Exit code 7.', lines: 'ended immediately' });
      }
      if (options.pageRetry && value === '1') return 'again';
      return options.changed && value === '1' ? { reason: 'Exit code 12.', lines: 'missing file' } : null;
    },
  });
  Object.assign(vscode.window, {
    onDidCloseTerminal(event: (terminal: unknown) => void) {
      listeners++;
      if (options.close && options.close !== 'status') queueMicrotask(() => event(webTerminal));
      return { dispose() { listeners--; } };
    },
    async showErrorMessage(text: string, button?: string) {
      messages.push(text);
      return options.close ? undefined : button;
    },
  });
  await runWhenReady(clients, environment);
  // Start commands do not wait for their siblings. Here all of their answers are available immediately.
  await setImmediate();
  assert.equal(listeners, 0, 'no abandoned requests');
  return { messages, opened, prepared, results, watches, claims, launches };
}

test('a watch, a claim and one terminal can all fail without losing the other command or repeating it', async () => {
  const { messages, opened, prepared, results, watches, claims } = await open({ failFirst: true });
  assert.equal(watches, 3);
  assert.equal(claims, 2);
  assert.deepEqual(opened, ['web', 'api', 'web']);
  assert.deepEqual(prepared, ['sh web.sh', "'sh' 'sally'\\''s script'", 'sh web.sh']);
  assert.deepEqual(results, [false, true, true]);
  assert.equal(messages.length, 3);
  assert.match(messages[0]!, /shop.*List unavailable/);
  assert.match(messages[1]!, /shop.*Claim unavailable/);
  assert.match(messages[2]!, /sh web\.sh.*No terminal/);
});

test('the list ends with the engine, for example when another window had it, and that is no failure', async () => {
  const { messages, opened, watches } = await open({ engineEnds: true });
  assert.deepEqual(opened, ['web', 'api']);
  assert.equal(watches, 1);
  assert.deepEqual(messages, []);
});

for (const changed of ['project', 'command'] as const) {
  test(`a stale retry cannot launch an outdated command after a change of ${changed}`, async () => {
    const { messages, opened } = await open({ changed });
    assert.deepEqual(opened, ['web', 'api']);
    assert.match(messages[0]!, /sh web\.sh.*12.*\nmissing file/);
    assert.match(messages[1]!, /Did not run.*stopped or changed/);
  });
}

test('a failure to close the old terminals after a restart cannot prevent the new commands', async () => {
  const { messages, opened } = await open({ restart: true });
  assert.deepEqual(opened, ['web', 'api', 'web', 'api']);
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /old terminal for web.*No such terminal/);
  assert.match(messages[1]!, /old terminal for api.*No such terminal/);
});

test('a retry already chosen in the terminal does not prompt a second time', async () => {
  const { messages, opened } = await open({ pageRetry: true });
  assert.deepEqual(opened, ['web', 'api', 'web']);
  assert.deepEqual(messages, []);
});

for (const changed of ['project', 'command'] as const) {
  test(`a page retry also checks for a change of ${changed}`, async () => {
    const { messages, opened } = await open({ pageRetry: true, changed });
    assert.deepEqual(opened, ['web', 'api']);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Did not run.*stopped or changed/);
  });
}

test('another window has claimed this start already', async () => {
  const { messages, opened, claims } = await open({ taken: true });
  assert.equal(claims, 1);
  assert.deepEqual(opened, []);
  assert.deepEqual(messages, []);
});

test('a terminal closed before the page takes its request releases the waiting start', async () => {
  const { messages, opened, results } = await open({ close: 'unopened' });
  assert.deepEqual(opened, ['web', 'api']);
  assert.deepEqual(results, [true, true, false]);
  assert.deepEqual(messages, []);
});

for (const close of ['event', 'status'] as const) {
  test(`a short command's failure arrives after the close via ${close}`, async () => {
    const { messages, opened } = await open({ close });
    assert.deepEqual(opened, ['web', 'api']);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /sh web\.sh.*Exit code 7\.\nended immediately/);
  });
}

test('Relaunch Active Terminal still has the shell and original command after the reservation is spent', async () => {
  const { launches } = await open({});
  assert.equal(launches[0]!.command, '/bin/sh');
  assert.deepEqual(launches[0]!.args, ['-c', 'trap : INT\nsh web.sh\ntrap - INT\n[ -x /bin/bash ] && exec /bin/bash\nexec /bin/sh']);
});
