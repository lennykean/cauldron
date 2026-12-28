// An independent extension can rely on VS Code removing the target first, or ask
// to keep the previous entry until it has checked whether replacement is possible.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopExtensions } from './desktop.mjs';
import { openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const extension = make('sample-files', { activationEvents: ['onStartupFinished'] }, `
const { workspace, Uri, FileType, FileSystemError, EventEmitter, Disposable } = require('vscode');

async function exercise(context, scheme, handlesOverwrite) {
  const entries = new Map(), calls = [], results = [];
  const changed = new EventEmitter();
  const read = uri => {
    if (!entries.has(uri.path)) throw FileSystemError.FileNotFound(uri);
    return entries.get(uri.path);
  };
  const transfer = action => (from, to, options) => {
    calls.push([action, options.overwrite, entries.get(to.path)]);
    if (handlesOverwrite && to.path === '/refuse') throw FileSystemError.Unavailable('keep the original');
    if (!handlesOverwrite && entries.has(to.path)) throw FileSystemError.FileExists(to);
    entries.set(to.path, read(from));
    if (action === 'rename') entries.delete(from.path);
  };
  const provider = {
    onDidChangeFile: changed.event,
    watch() { return new Disposable(() => {}); },
    stat(uri) {
      const folder = uri.path === '/';
      return { type: folder ? FileType.Directory : FileType.File, ctime: 1, mtime: 1, size: folder ? 0 : read(uri).length };
    },
    readDirectory() { return Array.from(entries.keys(), path => [path.slice(1), FileType.File]); },
    readFile(uri) { return Buffer.from(read(uri)); },
    writeFile(uri, bytes) { entries.set(uri.path, Buffer.from(bytes).toString()); },
    createDirectory() {},
    delete(uri) { calls.push(['delete', read(uri)]); entries.delete(uri.path); },
    rename: transfer('rename'),
    copy: transfer('copy')
  };
  const options = { isCaseSensitive: true };
  if (handlesOverwrite) options.handlesOverwrite = true;
  context.subscriptions.push(changed, workspace.registerFileSystemProvider(scheme, provider, options));
  for (const action of ['rename', 'copy']) {
    for (const kind of handlesOverwrite ? ['refuse', 'replace', 'keep'] : ['replace', 'keep']) {
      const from = Uri.parse(scheme + ':/source'), to = Uri.parse(scheme + ':/' + kind);
      entries.set(from.path, 'new');
      entries.set(to.path, 'previous');
      let ok = true;
      try { await workspace.fs[action](from, to, { overwrite: kind !== 'keep' }); }
      catch { ok = false; }
      results.push([action, kind, ok, entries.get(from.path), entries.get(to.path)]);
    }
  }
  return { calls, results };
}

exports.activate = async context => {
  const result = Uri.joinPath(workspace.workspaceFolders[0].uri, 'provider-results');
  try {
    const own = await exercise(context, 'samplefiles', true);
    const ordinary = await exercise(context, 'simplefiles', false);
    await workspace.fs.writeFile(result, Buffer.from(JSON.stringify({ own, ordinary })));
  } catch (error) {
    await workspace.fs.writeFile(result, Buffer.from(JSON.stringify({ error: String(error) })));
  }
};
`);

test('only providers that request it see the existing target on overwrite', async () => {
	const store = await desktopExtensions([extension]);
	let home;
	try {
		home = await openPage({ address: '', profile: process.env.QA_PROFILE, args: store.args, prepare: store.prepare });
		console.log(await home.browser.version());
		const shop = await openProject(home, { '.cauldron': 'dev:\n  image: alpine:3.20.5\n' });
		await store.install(shop, extension);
		const output = await until('the file provider response', () => home.exec('shop-dev', 'cat /workspaces/shop/provider-results 2>/dev/null || true'), 45_000);
		console.log('provider result', output);
		const { own, ordinary, error } = JSON.parse(output);
		assert.equal(error, undefined);
		const actions = ['rename', 'copy'];
		const replaced = action => [action, 'replace', true, action === 'rename' ? null : 'new', 'new'];
		const kept = (action, kind) => [action, kind, false, 'new', 'previous'];
		assert.deepEqual(own.calls, actions.flatMap(action => [[action, true, 'previous'], [action, true, 'previous']]));
		assert.deepEqual(own.results, actions.flatMap(action => [kept(action, 'refuse'), replaced(action), kept(action, 'keep')]));
		assert.deepEqual(ordinary.calls, actions.flatMap(action => [['delete', 'previous'], [action, true, null]]));
		assert.deepEqual(ordinary.results, actions.flatMap(action => [replaced(action), kept(action, 'keep')]));
	} finally {
		await home?.close();
		store.close();
	}
});
