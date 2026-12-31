import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { AnyPlace } from '@cauldron/api-client';

const calls: unknown[][] = [];
const uri = (parts: Record<string, string>) => ({ scheme: '', authority: '', path: '', fragment: '', ...parts,
  with(change: Record<string, string>) { return uri({ ...parts, ...change }); },
  toString() { const { scheme, authority = '', path, fragment } = this; return scheme + ':' + (authority && '//' + authority) + path + (fragment && '#' + fragment); } });
Object.assign(globalThis, { vscodeForFiles: {
  Uri: { from: uri }, FileType: { Directory: 2 }, FileSystemError: class extends Error {}, Position: class {}, Range: class {},
  workspace: { fs: { stat: async () => ({ type: 1 }) } },
  commands: { executeCommand: async (...call: unknown[]) => void calls.push(call) },
} });
const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'mock:vscode-files', shortCircuit: true } : next(specifier, context),
  load: (url, context, next) => url === 'mock:vscode-files' ? { format: 'module', shortCircuit: true, source:
    'export const { Uri, FileType, FileSystemError, Position, Range, workspace, commands } = globalThis.vscodeForFiles;' } : next(url, context),
});
const { addressIn, openFolder, openWish, workIn } = await import('../src/folders.ts');
hooks.deregister();

async function opened(place: AnyPlace, path = '/a.txt'): Promise<string> {
  calls.length = 0;
  await openWish({ place, path }, () => 'name');
  const [[command, what, options]] = calls as [[string, { files?: string }, unknown]];
  if (command === 'vscode.open') return 'here';
  assert.equal(command, '_cauldron.go');
  assert.equal(options, undefined, 'no other tab of the browser');
  return what.files!;
}

test('an environment only opens its own files, and Cauldron itself opens all others in the same tab', async () => {
  workIn({ container: 'shop', folder: '/shop', volume: undefined });
  assert.equal(await opened({ container: 'shop' }), 'here');
  assert.equal(await opened({ container: 'web' }), 'container://web/a.txt');
  assert.equal(await opened({ volume: 'cache' }), 'volume:/cache/a.txt');
  assert.equal(await opened({ host: true }), 'cauldron-home:/a.txt');
});

test('an environment that is stopped opens no files itself', async () => {
  workIn(undefined, true);
  for (const place of [{ container: 'web' }, { volume: 'cache' }, { host: true }] as AnyPlace[]) assert.notEqual(await opened(place), 'here');
  calls.length = 0;
  await openFolder(addressIn({ container: 'web' }, '/etc'), 'web: /etc');
  assert.deepEqual(calls, [['_cauldron.go', { files: 'container://web/etc' }]]);
  workIn(undefined);
  assert.equal(await opened({ container: 'web' }), 'here', 'this is Cauldron itself');
});
