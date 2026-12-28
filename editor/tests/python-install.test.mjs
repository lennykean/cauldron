// A person has no Python, and lets the extension install one. The real packages of Open VSX, uv and Python come from the
// internet, so this only runs with REAL=1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { builtBridge } from '../../server/bridge.ts';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';

const skip = !process.env.REAL && 'REAL=1 loads the real packages';
const kept = fs.mkdtempSync(path.join(tmpdir(), 'cauldron-python-'));
let home, shop, store;

const load = async (address, file) => {
	const answer = await fetch(address);
	assert.ok(answer.ok, `${answer.status} for ${address}`);
	fs.writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
};

/** As in the store, unpacked next to its archive: see desktop.mjs. */
async function pack(id) {
	const { version, downloads } = await (await fetch(`https://open-vsx.org/api/${id.replace('.', '/')}`)).json();
	const target = downloads['linux-arm64'] ? 'linux-arm64' : 'universal';
	const name = path.join(kept, id);
	await load(downloads[target], `${name}.vsix`);
	if (downloads['alpine-arm64']) await load(downloads['alpine-arm64'], `${name}@alpine-arm64.vsix`);
	fs.mkdirSync(name);
	execFileSync('unzip', ['-q', `${name}.vsix`, 'extension/*', '-d', name]);
	const file = path.join(name, 'extension/package.json');
	if (target !== 'universal') fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), __target: target }));
	console.log(`${id} ${version} ${target}`);
	return `${name}.vsix`;
}

before(async () => {
	if (skip) return;
	store = await desktopExtensions([await pack('ms-python.python'), await pack('ms-python.debugpy'), await pack('ms-python.vscode-python-envs')]);
	// The container loads uv and Python itself.
	home = await openPage({ address: '', args: store.args, prepare: store.prepare, server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
	shop = await openProject(home, { 'app.py': 'open("/tmp/ran", "w").write("hello")\n', '.cauldron': 'dev:\n  image: alpine:3.20.5\n' });
	await shop.page.setViewport({ width: 1385, height: 860 });
});
after(async () => {
	await home?.close();
	store?.close();
});

const button = label => shop.page.evaluateHandle(label => [...document.querySelectorAll('.monaco-button')].find(one => one.checkVisibility() && one.innerText.trim() === label), label).then(found => found.asElement());

test('after the installation and a reload, the button above a file runs it', { skip, timeout: 600_000 }, async () => {
	const { page } = shop;
	void shop.command('workbench.extensions.installExtension', 'ms-python.python').catch(() => {});
	await until('the question about the publisher', () => button('Trust Publisher & Install'), 60_000).then(found => found.click());
	const open = () => page.evaluate(() => void globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file('/workspaces/shop/app.py')));
	await open();
	await until('the offer of a Python', () => button('Install uv and Python'), 120_000).then(found => found.click());
	const version = () => page.$$eval('.statusbar-item', all => all.some(one => /Python 3\.\d+/.test(one.innerText)));
	await until('its version in the status bar', version, 240_000);
	await shop.reload();
	await until('its version after the reload', version, 120_000);
	await open();
	// The extension looks for its Python in this time, and says on the button what it does.
	await until('the program to run', async () => {
		if ((await home.exec('shop-dev', 'cat /tmp/ran 2>&1; true')).trim() === 'hello') return true;
		await shop.command('notifications.clearAll');
		await page.click('.editor-actions .codicon-play, .editor-actions .codicon-run').catch(() => {});
		await new Promise(resolve => setTimeout(resolve, 8000));
		const news = await shop.text('.notifications-toasts');
		assert.doesNotMatch(news, /No Python interpreter is selected/);
	}, 90_000);
});
