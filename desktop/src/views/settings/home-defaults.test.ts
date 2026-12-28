import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, CauldronClient, jsonResponse } from '@cauldron/api-client';
import { saveSelection, selection, updateHomeDefaults } from './home-defaults.ts';

const variables = '/root/.cauldron-variable-defaults.json';
const bindings = '/root/.cauldron-file-defaults.json';

function preferences(files = new Map<string, string[]>()) {
  const client = new CauldronClient({
    async request({ method, path }) {
      const url = new URL(path, 'http://localhost');
      const name = url.searchParams.get('path')!;
      assert.equal(url.searchParams.get('host'), '1');
      if (!files.has(name)) return jsonResponse(404, {});
      if (url.pathname.endsWith('/stat')) return jsonResponse(200, { type: 'file' });
      if (url.pathname.endsWith('/content')) return jsonResponse(200, files.get(name));
      if (url.pathname.endsWith('/move')) {
        const to = url.searchParams.get('to')!;
        if (files.has(to) && url.searchParams.get('overwrite') === '0') return jsonResponse(409, {});
        files.set(to, files.get(name)!);
      } else assert.equal(method, 'DELETE');
      files.delete(name);
      return jsonResponse(200, {});
    },
  });
  client.files.write = async (place, path, bytes, options) => {
    assert.deepEqual(place, { host: true });
    assert.equal(options?.mode, 0o600);
    assert.ok(bytes instanceof Uint8Array);
    files.set(path, JSON.parse(new TextDecoder().decode(bytes)));
  };
  return { files, client };
}

test('a stale Settings tab cannot bring back cleared defaults', async () => {
  const { files, client } = preferences();
  files.set(variables, ['EDITOR', 'LANG']);
  const saved = await selection(client, 'variable');
  await saveSelection(client, 'variable', [], saved);
  await assert.rejects(saveSelection(client, 'variable', ['EDITOR'], saved), /changed/i);
  assert.deepEqual([...files], [[variables, []]]);
});

test('two first saves cannot both replace the missing selection', async () => {
  const { files, client } = preferences();
  const changes = await Promise.allSettled([
    saveSelection(client, 'file', ['/root/.config/gh'], undefined),
    saveSelection(client, 'file', [], undefined),
  ]);
  assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual([...files], [[bindings, changes[0]!.status === 'fulfilled' ? ['/root/.config/gh'] : []]]);
});

test('a failed write removes the partial temporary file and preserves the saved list', async () => {
  const { files, client } = preferences();
  files.set(variables, ['LANG']);
  client.files.write = async (_, path) => {
    files.set(path, []);
    throw new ApiError(500, 'write failed');
  };
  await assert.rejects(saveSelection(client, 'variable', [], ['LANG']), /write failed/);
  assert.deepEqual([...files], [[variables, ['LANG']]]);
});

test('only one of two simultaneous edits of the same list succeeds', async () => {
  const { files, client } = preferences();
  const before = ['LANG', 'EDITOR'];
  files.set(variables, before);
  const changes = await Promise.allSettled([
    saveSelection(client, 'variable', ['LANG'], before),
    saveSelection(client, 'variable', ['EDITOR'], before),
  ]);
  assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual([...files], [[variables, changes[0]!.status === 'fulfilled' ? ['LANG'] : ['EDITOR']]]);
});

test('a failed replacement can leave a newer list at the temporary name', async () => {
  const { files, client } = preferences();
  files.set(variables, ['EDITOR']);
  client.files.move = async (_, temp, to) => {
    // The engine exchanges the two names before checking the displaced file.
    files.set(to, files.get(temp)!);
    files.set(temp, ['LANG']);
    throw new ApiError(409, 'The destination changed.');
  };
  await assert.rejects(saveSelection(client, 'variable', [], ['EDITOR']), /\.cauldron-variable-defaults\.json\./);
  assert.deepEqual([...files.values()], [[], ['LANG']]);
});

test('reading defaults needs no browser storage in the Settings frame', async t => {
  const { files, client } = preferences();
  files.set(variables, []);
  t.mock.getter(globalThis, 'navigator', () => ({
    get locks() { throw new DOMException('Sandboxed frame', 'SecurityError'); },
  }));
  assert.deepEqual(await selection(client, 'variable'), []);
});

test('a caller without navigator can still load and save selections', async t => {
  const { client, files } = preferences();
  t.mock.getter(globalThis, 'navigator', () => undefined);
  assert.equal(await selection(client, 'file'), undefined);
  await saveSelection(client, 'file', [], undefined);
  assert.deepEqual(await selection(client, 'file'), []);
  const changes = await Promise.all([
    updateHomeDefaults(client, { kind: 'file', names: ['/root/.npmrc'], previous: [] }),
    updateHomeDefaults(client, { kind: 'file', names: ['/root/.gitconfig'], previous: [] }),
  ]);
  assert.equal(changes.filter(answer => answer.ok).length, 1);
  assert.deepEqual([...files], [[bindings, ['/root/.npmrc']]]);
});

test('invalid preferences fail without including file contents in launcher errors', async () => {
  const { files, client } = preferences();
  files.set(variables, ['EDITOR=example']);
  await assert.rejects(selection(client, 'variable'), /^Error: Invalid container defaults\.$/);
  client.files.read = async () => new TextEncoder().encode('unexpected content');
  await assert.rejects(selection(client, 'variable'), /^Error: Invalid container defaults\.$/);
});

test('two editor pages saving through their own clients cannot both claim the same snapshot', async () => {
  const { files, client } = preferences();
  const other = preferences(files);
  const page = await import(new URL('./home-defaults.ts?second-page', import.meta.url).href) as typeof import('./home-defaults.ts');
  const previous = ['LANG', 'EDITOR'];
  files.set(variables, previous);
  const outcomes = await Promise.all([
    updateHomeDefaults(client, { kind: 'variable', names: ['LANG'], previous }),
    page.updateHomeDefaults(other.client, { kind: 'variable', names: ['EDITOR'], previous }),
  ]);
  assert.equal(outcomes.filter(answer => answer.ok).length, 1);
  assert.ok(outcomes.some(answer => !answer.ok && /changed/.test(answer.error)));
  assert.deepEqual([...files], [[variables, outcomes[0].ok ? ['LANG'] : ['EDITOR']]]);
});

test('the host accepts only names and canonical Home bindings', async () => {
  const { files, client } = preferences();
  for (const change of [
    { kind: 'variable', names: ['LANG=en'], previous: null },
    { kind: 'file', names: ['~/.config/git'], previous: null },
    { kind: 'file', names: [variables], previous: null },
    { kind: 'other', names: [], previous: null },
  ]) {
    assert.deepEqual(await updateHomeDefaults(client, change), { ok: false, error: 'Invalid container defaults.' });
  }
  assert.equal(files.size, 0);
});
