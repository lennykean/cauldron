import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse, streamOf, type ApiRequest, type Terminal } from '../src/index.ts';

const encoder = new TextEncoder();

test('sends what docs/docker-api.md describes', async () => {
  const requests: string[] = [];
  const { terminals } = new CauldronClient({
    async request({ method, path, body, upgrade }: ApiRequest) {
      requests.push([method, path, body, upgrade && 'both ways'].filter(Boolean).join(' '));
      if (upgrade) return { status: 101, headers: {}, body: streamOf(encoder.encode('$ ')), input: new WritableStream<Uint8Array>() };
      return path.endsWith('/terminals') ? jsonResponse(201, { Id: '7f' }) : { status: 204, headers: {}, body: streamOf() };
    },
  });
  assert.equal(await terminals.create({ container: 'shop-dev', exec: { Cmd: ['bash'], ConsoleSize: [24, 80] }, labels: { name: 'Shell' } }), '7f');
  const { output } = await terminals.attach('7f', { size: { width: 80, height: 24 } });
  assert.equal(await new Response(output as ReadableStream<Uint8Array<ArrayBuffer>>).text(), '$ ');
  await terminals.attach('7f');
  await terminals.label('7f', { name: 'Tests', color: null });
  await terminals.remove('7f');
  assert.deepEqual(requests, [
    'POST /cauldron/v1/terminals {"container":"shop-dev","exec":{"Cmd":["bash"],"ConsoleSize":[24,80]},"labels":{"name":"Shell"}}',
    'POST /cauldron/v1/terminals/7f/attach?w=80&h=24 both ways',
    'POST /cauldron/v1/terminals/7f/attach both ways',
    'POST /cauldron/v1/terminals/7f {"labels":{"name":"Tests","color":null}}',
    'DELETE /cauldron/v1/terminals/7f',
  ]);
});

test('follows the list', async () => {
  const { terminals } = new CauldronClient({
    async request({ path }: ApiRequest) {
      assert.equal(path, '/cauldron/v1/terminals?stream=1');
      return { status: 200, headers: {}, body: streamOf(encoder.encode('[]\n[{"id":"7f"}]\n')) };
    },
  });
  const seen: Terminal[][] = [];
  for await (const list of await terminals.follow()) seen.push(list);
  assert.deepEqual(seen.map((list) => list.map(({ id }) => id)), [[], ['7f']]);
});
