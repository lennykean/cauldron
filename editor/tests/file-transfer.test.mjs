// A project extension uses workspace.fs. Its aliases and replacements must be safe too.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopExtensions } from './desktop.mjs';
import { openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const folder = '/workspaces/shop';
const extension = make('file-transfer', { activationEvents: ['onStartupFinished'] }, `
const { workspace, Uri } = require('vscode');
const at = path => Uri.joinPath(workspace.workspaceFolders[0].uri, path);
const fs = workspace.fs;
exports.activate = async () => {
  const read = async path => Buffer.from(await fs.readFile(at(path))).toString();
  try {
    const options = { overwrite: true };
    const refused = [];
    for (const action of ['rename', 'copy']) {
      try { await fs[action](at('papers/one'), at('alias/one'), options); }
      catch (error) { if (!/same file/i.test(error.message)) throw error; refused.push(action); }
    }
    const saved = await read('papers/one');
    await fs.copy(at('papers'), at('out'), options);
    let rejected = false;
    try { await fs.rename(at('papers'), at('alias/nested'), options); }
    catch { rejected = true; }
    const result = [saved, await read('out/one'), await read('alias/one'), rejected, refused];
    await fs.writeFile(at('result'), Buffer.from(JSON.stringify(result)));
  } catch (error) {
    await fs.writeFile(at('result'), Buffer.from(String(error)));
  }
};
`);

test('workspace.fs leaves aliases alone, replaces a whole folder and refuses a nested move', async () => {
	const store = await desktopExtensions([extension]);
	let home;
	try {
		home = await openPage({ address: '', profile: process.env.QA_PROFILE, args: store.args, prepare: store.prepare });
		console.log(await home.browser.version());
		const shop = await openProject(home, {
			'.cauldron': 'dev:\n  image: alpine:3.20.5\n', 'papers/one': 'signed', 'out/old': 'previous'
		});
		const run = command => home.exec('shop-dev', `cd ${folder} && ${command}`);
		const inspect = 'stat -c "%i:%a:%s" papers/one && cat papers/one';
		const before = await run(`ln -s papers alias && chmod 700 papers/one && ${inspect}`);
		console.log('saved before', before);
		await store.install(shop, extension);
		const result = await until('the result from workspace.fs', () => run('cat result 2>/dev/null || true'), 45_000);
		console.log('workspace.fs', result, 'after', await run(inspect));
		assert.deepEqual(JSON.parse(result), ['signed', 'signed', 'signed', true, ['rename', 'copy']]);
		assert.equal(await run(inspect), before);
		assert.equal((await run('ls out && stat -c %a out/one')).trim(), 'one\n700');
	} finally {
		await home?.close();
		store.close();
	}
});
