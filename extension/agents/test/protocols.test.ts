// What Claude Code sees of the editor. The messages are those that were seen between the real program, version
// 2.1.358, and an editor.
import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve, type Site } from '../../../machine/src/http-server.ts';
import { connectionOf } from '../../../machine/src/way-out-node.ts';
import { claudeServer, mention } from '../src/claude.ts';
import type { McpServer } from '../src/mcp.ts';
import { FakeEditor } from './fake-editor.ts';

async function open(t: TestContext, site: Site): Promise<number> {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    t.after(() => socket.destroy());
    void serve(connectionOf(socket), site);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

const siteOf = (server: McpServer): Site => ({ answer: (request) => server.answerRequest(request), connect: () => (socket) => server.useSocket(socket) });

type News = { method: string; params: Record<string, unknown> };

/** A client over a WebSocket. */
async function connect(t: TestContext, port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, 'mcp');
  t.after(() => socket.close());
  const news: News[] = [];
  const answers = new Map<number, (answer: any) => void>();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id === undefined) news.push(message);
    else answers.get(message.id)!(message.result ?? message.error);
  });
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  let count = 0;
  const tell = (method: string, params: object = {}) => socket.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  const ask = (method: string, params: object = {}) => {
    const id = ++count;
    socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return new Promise<any>((resolve) => answers.set(id, resolve));
  };
  /** The texts of the answer. */
  const call = async (name: string, args: object = {}) => (await ask('tools/call', { name, arguments: args })).content.map(({ text }: { text: string }) => text);
  return { socket, news, tell, ask, call };
}

async function until(what: string, check: () => unknown): Promise<void> {
  for (let i = 0; !check(); i++) {
    if (i > 200) throw new Error(`Never happened: ${what}`);
    await sleep(10);
  }
}

test('Claude Code knows what is selected', async (t) => {
  const editor = new FakeEditor();
  editor.select('/work/a b.ts', 2, 'const', 4);
  let process = 0;
  const server = claudeServer(editor, (pid) => (process = pid));
  const { socket, news, tell, ask } = await connect(t, await open(t, siteOf(server)));
  const { serverInfo, capabilities } = await ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.358' } });
  assert.deepEqual([serverInfo.name, capabilities], ['Cauldron', { tools: {} }]);
  tell('notifications/initialized');
  tell('ide_connected', { pid: 77 });
  await until('it hears of the selection', () => news.length === 1 && process === 77);
  assert.deepEqual(news[0], {
    jsonrpc: '2.0',
    method: 'selection_changed',
    params: { text: 'const', filePath: '/work/a b.ts', fileUrl: 'file:///work/a%20b.ts', selection: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 }, isEmpty: false } },
  });
  editor.select('/work/b.ts', 7);
  mention(server, '/work/b.ts', 2, 6);
  await until('it hears more', () => news.length === 3);
  assert.deepEqual(news[1]!.params.selection, { start: { line: 7, character: 0 }, end: { line: 7, character: 0 }, isEmpty: true });
  assert.deepEqual(news[2]!, { jsonrpc: '2.0', method: 'at_mentioned', params: { filePath: '/work/b.ts', lineStart: 2, lineEnd: 6 } });
  await until('it hears once more where they are, in case it did not listen yet', () => news.length === 4);
  assert.deepEqual(news[3], news[1]);
  assert.equal(editor.listeners, 1);
  socket.close();
  await until('nobody listens any more', () => editor.listeners === 0);
});

test('a suggestion of Claude Code can be answered in the editor or in its terminal', async (t) => {
  const editor = new FakeEditor();
  const { call } = await connect(t, await open(t, siteOf(claudeServer(editor))));
  const suggest = (tab: string) => call('openDiff', { old_file_path: '/work/a.ts', new_file_path: '/work/a.ts', new_file_contents: 'new', tab_name: tab });

  const accepted = suggest('one');
  await until('it is there', () => editor.suggestions.length === 1);
  assert.equal(editor.suggestions[0]!.path, '/work/a.ts');
  editor.suggestions[0]!.decide({ isAccepted: true, text: 'newer' });
  assert.deepEqual(await accepted, ['FILE_SAVED', 'newer']);
  assert.deepEqual(await call('close_tab', { tab_name: 'one' }), ['TAB_CLOSED']);

  const rejected = suggest('two');
  await until('it is there', () => editor.suggestions.length === 1);
  editor.suggestions[0]!.decide({ isAccepted: false });
  assert.deepEqual(await rejected, ['DIFF_REJECTED', 'two']);

  const answeredThere = suggest('three');
  await until('it is there', () => editor.suggestions.length === 1);
  assert.deepEqual(await call('close_tab', { tab_name: 'three' }), ['TAB_CLOSED']);
  assert.deepEqual(await answeredThere, ['TAB_CLOSED']);
  assert.equal(editor.suggestions.length, 0);

  const left = [suggest('four'), suggest('five')];
  await until('they are there', () => editor.suggestions.length === 2);
  assert.deepEqual(await call('closeAllDiffTabs'), ['CLOSED_2_DIFF_TABS']);
  assert.deepEqual(await Promise.all(left), [['TAB_CLOSED'], ['TAB_CLOSED']]);
});

test('Claude Code looks for problems after its changes', async (t) => {
  const editor = new FakeEditor();
  const at = (line: number) => ({ start: { line, character: 1 }, end: { line, character: 2 } });
  editor.found = [
    { path: '/work/a.ts', message: "Cannot find name 'x'.", severity: 'error', source: 'ts', code: '2304', ...at(3) },
    { path: '/work/b.py', message: 'unused import', severity: 'warning', ...at(0) },
  ];
  const { call, ask } = await connect(t, await open(t, siteOf(claudeServer(editor))));
  const [all] = await call('getDiagnostics');
  assert.deepEqual(JSON.parse(all).map(({ uri }: { uri: string }) => uri), ['file:///work/a.ts', 'file:///work/b.py']);
  const [one] = await call('getDiagnostics', { uri: 'file:///work/a.ts' });
  assert.deepEqual(JSON.parse(one), [
    { uri: 'file:///work/a.ts', diagnostics: [{ message: "Cannot find name 'x'.", severity: 'Error', range: at(3), source: 'ts', code: '2304' }] },
  ]);
  const { tools } = await ask('tools/list');
  assert.deepEqual(tools.filter(({ description }: { description?: string }) => description).map(({ name }: { name: string }) => name), ['getDiagnostics'], 'the model sees no other one');
});
