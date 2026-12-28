import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse, type Login } from '@cauldron/api-client';
import { bindingPaths, covers, fileStatus, itemsOf, projectNeeds, requested } from './home-data.ts';
import { readHomeChoices, readHomeDefaults } from './home-defaults.ts';

const shop = { id: 'p1', name: 'shop' };
const grant = { project: shop, at: null, gives: true, mayWrite: false, since: 1, used: null };
const login = (more: Partial<Login>): Login => ({
  id: 'v1', kind: 'variable', site: null, repository: null, name: 'EDITOR', key: null, isSecret: true, value: null,
  created: 1, createdBy: null, permissions: [], used: null, ...more,
});

test('the view keeps no values or usage details, including for public settings', () => {
  const rows = itemsOf([
    login({ kind: 'git' }), login({ kind: 'file', name: '/root/.gitconfig' }),
    login({ isSecret: false, value: 'private-text', permissions: [grant] }),
  ], 'variable');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.isSecret, false);
  assert.ok(!JSON.stringify(rows).includes('private-text'));
  assert.ok(!('value' in rows[0]!));
  assert.ok(!('used' in rows[0]!.grants[0]!));
});

test('same-name variables keep separate scopes and cannot replace the wrong login by name', () => {
  const rows = itemsOf([login({ permissions: [grant] }), login({ id: 'v2' })], 'variable');
  assert.deepEqual(rows.map(({ id, grants, canEdit }) => [id, grants.length, canEdit]), [['v1', 1, true], ['v2', 0, false]]);
  assert.equal(requested(rows, { name: 'EDITOR', project: shop, write: false }), false);
  assert.equal(requested(rows, { name: 'EDITOR', project: { ...shop, id: 'other' }, write: false }), true);
});

test('bindings cover only Cauldron Home and separate program logins from settings', () => {
  const rows = itemsOf(['/root/.config/gh/', '~/.custom', '/tmp/test', '/root/../x'].map(name => login({ name, kind: 'file' })), 'file');
  const paths = bindingPaths(rows);
  for (const path of ['.gitconfig', '.npmrc', '.config/gh', '.codex/auth.json', '.claude/.credentials.json', '.local/share/opencode/auth.json', '.custom']) {
    assert.ok(paths.includes('/root/' + path), path);
  }
  assert.ok(paths.every(path => path.startsWith('/root/.') && !path.includes('..')));
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(!paths.includes('/root/.claude'));
  assert.equal(rows[0]!.grants.length, 0);
});

test('folder access covers children, without granting writes or matching siblings', () => {
  const rows = itemsOf([login({ name: '/root/.config', kind: 'file', permissions: [grant] })], 'file');
  const need = { name: '~/.config/gh', project: shop, write: false };
  assert.equal(covers(rows[0]!, '/root/.config/gh'), true);
  assert.equal(covers(rows[0]!, '/root/.config2'), false);
  assert.equal(requested(rows, need), false);
  assert.equal(requested(rows, { ...need, write: true }), true);
});

test('only declared Home needs use project access, preserving the original name for consent', async () => {
  const calls: string[] = [];
  const client = new CauldronClient({
    async request({ path, method }) {
      calls.push(method + ' ' + path);
      if (path.endsWith('/access/shop')) return jsonResponse(200, { project: shop });
      const file = { kind: 'file', write: true, state: 'offered' };
      return jsonResponse(200, [
        { name: 'shop', needs: [{ ...file, name: '~/.config/gh/' }, { ...file, name: '/tmp/test' }] },
        { name: 'blog', needs: [{ kind: 'variable', name: 'EDITOR' }] },
      ]);
    },
  });
  const needs = await projectNeeds(client, 'file', new AbortController().signal);
  assert.deepEqual(needs, [{ name: '~/.config/gh/', project: shop, write: true }]);
  assert.deepEqual(calls, ['GET /cauldron/v1/environments', 'GET /cauldron/v1/access/shop']);
});

test('binding status uses only host metadata and distinguishes missing from unavailable', async () => {
  const calls: string[] = [];
  const client = new CauldronClient({
    async request({ path, method }) {
      calls.push(method + ' ' + path);
      if (path.includes('missing')) return jsonResponse(404, {});
      if (path.includes('error')) return jsonResponse(500, {});
      return jsonResponse(200, { type: 'directory' });
    },
  });
  const signal = new AbortController().signal;
  assert.equal(await fileStatus(client, '/root/.config/gh', signal), 'Folder');
  assert.equal(await fileStatus(client, '/root/.missing', signal), 'Missing');
  assert.equal(await fileStatus(client, '/root/.error', signal), 'Unavailable');
  assert.ok(calls.every(call => call.startsWith('GET /cauldron/v1/files/stat?host=1&path=%2Froot%2F.')));
});

test('launch uses current project IDs and read-only grants even when the selection predates a revocation', async () => {
  const chosen = ['/root/.custom'];
  const logins = [
    login({ permissions: [grant] }),
    login({ id: 'v2', name: 'LANG', isSecret: false, value: 'example' }),
    login({ id: 'f1', kind: 'file', name: chosen[0]!, permissions: [grant] }),
  ];
  const client = new CauldronClient({
    async request({ path, method }) {
      assert.equal(method, 'GET');
      const url = new URL(path, 'http://localhost');
      if (path.endsWith('/logins')) return jsonResponse(200, { logins, lock: 'none' });
      const name = url.searchParams.get('path')!;
      if (url.pathname.endsWith('/stat')) return jsonResponse(200, { type: 'file' });
      if (name === '/root/.cauldron-variable-defaults.json') return jsonResponse(200, ['EDITOR']);
      assert.equal(name, '/root/.cauldron-file-defaults.json');
      return jsonResponse(200, chosen);
    },
  });
  const { available, defaults } = await readHomeChoices(client, shop.id);
  assert.deepEqual(available.variables, ['EDITOR', 'LANG']);
  assert.deepEqual(defaults, { variables: ['EDITOR'], bindings: [{ source: chosen[0], target: '~/.custom', readOnly: true }] });
  const none = { variables: [], bindings: [] };
  assert.deepEqual(await readHomeDefaults(client, shop.name), none);
  for (const item of logins) item.permissions = [];
  assert.deepEqual(await readHomeDefaults(client, shop.id), none);
});
