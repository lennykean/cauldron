import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpServer, type Client } from '../src/mcp.ts';

const encoder = new TextEncoder();

async function post(server: McpServer, message: object): Promise<any> {
  const response = await server.answerRequest({ method: 'POST', target: '/', headers: [], body: encoder.encode(JSON.stringify({ jsonrpc: '2.0', ...message })), signal: AbortSignal.timeout(5000) });
  return response.status === 202 ? undefined : response.json();
}

test('says what it is, and which tools it has', async () => {
  const clients: Client[] = [];
  const server = new McpServer({
    name: 'cauldron',
    version: '1.0.0',
    instructions: 'Look first.',
    onClient: (client) => clients.push(client),
    tools: [{ name: 'look', title: 'Look', description: 'Looks around.', isReading: true, input: { properties: { at: { type: 'string' } } }, call: async ({ at }) => `Looked at ${at}` }],
  });
  const { result } = await post(server, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex', version: '0.180.0' } } });
  assert.deepEqual(result, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'cauldron', version: '1.0.0' }, instructions: 'Look first.' });
  assert.deepEqual(clients, [{ name: 'codex', version: '0.180.0' }]);
  assert.equal(await post(server, { method: 'notifications/initialized' }), undefined);
  const { tools } = (await post(server, { id: 2, method: 'tools/list' })).result;
  assert.deepEqual(tools, [{
    name: 'look',
    title: 'Look',
    description: 'Looks around.',
    inputSchema: { type: 'object', properties: { at: { type: 'string' } } },
    annotations: { title: 'Look', readOnlyHint: true, openWorldHint: false },
    _meta: { 'anthropic/alwaysLoad': true },
  }]);
  assert.deepEqual((await post(server, { id: 'x', method: 'tools/call', params: { name: 'look', arguments: { at: 'it' } } })), { jsonrpc: '2.0', id: 'x', result: { content: [{ type: 'text', text: 'Looked at it' }] } });
});

test('says what went wrong', async () => {
  const server = new McpServer({ name: 'cauldron', version: '1', tools: [{ name: 'break', input: {}, call: () => Promise.reject(new Error('It is broken')) }] });
  assert.deepEqual((await post(server, { id: 1, method: 'tools/call', params: { name: 'break' } })).result, { content: [{ type: 'text', text: 'It is broken' }], isError: true });
  assert.deepEqual((await post(server, { id: 2, method: 'tools/call', params: { name: 'other' } })).error, { code: -32602, message: 'There is no tool other' });
  assert.deepEqual((await post(server, { id: 3, method: 'resources/list' })).error, { code: -32601, message: 'There is no method resources/list' });
});

test('a client can cancel a call', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const server = new McpServer({
    name: 'cauldron',
    version: '1',
    tools: [{ name: 'wait', input: {}, call: (_, signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('Cancelled'))); resolve(); }) }],
  });
  const waiting = post(server, { id: 7, method: 'tools/call', params: { name: 'wait' } });
  await promise;
  await post(server, { method: 'notifications/cancelled', params: { requestId: 7 } });
  assert.equal((await waiting).result.content[0].text, 'Cancelled');
});

test('answers with a stream that says at once that it is there', async () => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const server = new McpServer({ name: 'cauldron', version: '1', tools: [{ name: 'ask', input: {}, call: () => promise }] });
  const headers: [string, string][] = [['accept', 'application/json, text/event-stream']];
  const body = encoder.encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask' } }));
  const response = await server.answerRequest({ method: 'POST', target: '/', headers, body, signal: AbortSignal.timeout(5000) });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await reader.read()).value, ': \n\n', 'before there is an answer');
  resolve('Yes');
  const { value } = await reader.read();
  assert.deepEqual(JSON.parse(value!.replace('event: message\ndata: ', '')).result.content, [{ type: 'text', text: 'Yes' }]);
  assert.equal((await reader.read()).done, true);
});
