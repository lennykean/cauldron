// An installed extension that wants to replace itself with a package from the project, as those do that are only a loader
// for one. Whatever runs in that project can have changed the package, so each limit of installedExtensions/replacing.ts
// has an attack here. The extensions are made here, and the machine is the real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test as nodeTest } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

/** Says who it is, and has a command with which it asks as an extension does. */
const asks = text => `const vscode = require('vscode');
const install = (...args) => vscode.commands.executeCommand('workbench.extensions.command.installFromVSIX', ...args).then(() => 'done', error => String(error.message));
const file = name => vscode.Uri.file('/workspaces/shop/' + name + '.vsix');
exports.activate = context => {
	const { publisher, version } = context.extension.packageJSON;
	vscode.window.showInformationMessage(${JSON.stringify(text)} + ' runs with ' + version);
	const add = (name, run) => context.subscriptions.push(vscode.commands.registerCommand(publisher + '.' + name, run));
	add('ask', name => install([file(name)]));
	add('askWithOne', name => install(file(name)));
	add('askTwice', name => Promise.all([install([file(name)]), install([file(name)])]));
	add('askForAddress', address => install([vscode.Uri.parse(address)]));
	add('askForNothing', () => install());
	add('version', () => version);
};
`;
const atOnce = { activationEvents: ['*'] };
const loader = { publisher: 'by-loader', name: 'loader', displayName: 'Loader', ...atOnce };
const packs = [
	make('loader', { ...loader, version: '2.0.0' }, asks('The loader')),
	make('other', { ...atOnce }, asks('The other one')),
	make('needed', { ...atOnce }, asks('The needed one')),
];
const files = {
	whole: make('whole', { ...loader, displayName: 'Cauldron', version: '2.0.1', extensionDependencies: ['by-needed.needed'], extensionPack: ['by-nobody.nobody'] }, asks('The whole one')),
	changed: make('changed', { ...loader, version: '2.0.2' }, asks('The changed one')),
	old: make('old', { ...loader, version: '1.9.9' }, asks('The old one')),
	stranger: make('stranger-file', { publisher: 'by-stranger', name: 'loader', ...atOnce, version: '9.0.0' }, asks('The stranger')),
	ours: make('ours-file', { publisher: 'cauldron', name: 'languages', ...atOnce, version: '9.0.0' }, asks('The impostor')),
};

let home, shop, store;
before(async () => {
	store = await desktopExtensions(packs);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	for (const name of Object.keys(files)) await copy(name, files[name]);
	await store.install(shop, packs[0]);
	await until('the loader', async () => (await news(shop)).includes('The loader runs with 2.0.0'), 60_000);
});
after(async () => {
	await home?.close();
	store?.close();
});

const copy = (name, from) => home.page.evaluate(async (name, content) => {
	await globalThis.testEngine.cauldron.files.write({ volume: 'shop' }, `/${name}.vsix`, Uint8Array.from(atob(content), letter => letter.charCodeAt(0)));
}, name, fs.readFileSync(from).toString('base64'));
const news = window => window.text('.notifications-toasts');
const kept = () => home.page.evaluate(async () => (await caches.has('extension-files')) ? (await (await caches.open('extension-files')).keys()).length : 0);
const QUESTION = /'Loader \(by-loader\.loader\)' wants to replace itself with version/;
const questions = async () => (await news(shop)).match(new RegExp(QUESTION, 'g'))?.length ?? 0;
const press = label => shop.page.evaluate(label => {
	const button = [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(one => one.textContent === label);
	button?.click();
	return !!button;
}, label);
/** The page starts again, and with it all that it has remembered only for itself. */
async function reload(window, version) {
	await window.reload();
	await until(`the extension with ${version}`, async () => await window.command('by-loader.version').catch(() => '') === version, 90_000);
}

/** A test that fails says what the page has logged. */
const test = (name, work) => nodeTest(name, () => work().catch(error => { throw new Error(`${error.message}. The log ends with:\n${shop.log.slice(-25).join('\n').slice(-6000)}`); }));

test('one of another name does not come, nor an older one, and nobody is asked', async () => {
	assert.match(await shop.command('by-loader.ask', 'stranger'), /can only replace itself, and this is by-stranger\.loader/);
	assert.match(await shop.command('by-loader.ask', 'ours'), /Cauldron brings '[^']+' itself/);
	assert.match(await shop.command('by-loader.ask', 'old'), /1\.9\.9 is older than 2\.0\.0/);
	assert.equal(await questions(), 0);
	assert.equal(await kept(), 0);
});

test('an extension cannot ask for another one that is installed', async () => {
	await store.install(shop, packs[1]);
	await until('the other one', async () => (await news(shop)).includes('The other one runs'), 60_000);
	assert.match(await shop.command('by-other.ask', 'whole'), /can only replace itself, and this is by-loader\.loader/);
	assert.equal(await questions(), 0);
});

test('only a file of this project can come', async () => {
	assert.match(await shop.command('by-loader.askForAddress', 'volume:/home/evil.vsix'), /is not in the environment/);
	assert.match(await shop.command('by-loader.askForAddress', 'https://example.com/evil.vsix'), /can only replace itself with a file of its environment/);
	assert.match(await shop.command('by-loader.askForNothing'), /can only replace itself with a file of its environment/);
	assert.equal(await questions(), 0);
});

test('there is one question, and none after a no until the page starts again', async () => {
	await shop.command('notifications.clearAll');
	// VS Code shows three notices in 0.8 seconds, and more only behind the bell. The installation just now had some.
	await sleep(1000);
	const answers = shop.command('by-loader.askTwice', 'whole');
	let early;
	answers.then(both => { early = both; }, error => { early = error.message; });
	const text = await until('the question', async () => QUESTION.test(await news(shop)) && news(shop)).catch(async error => {
		await shop.start('notifications.showList');
		await sleep(1000);
		throw new Error(`${error.message}. The answers are ${JSON.stringify(early)}, and the list has ${await shop.text('.notifications-center .notification-list-item-message')}`);
	});
	assert.match(text, /version 2\.0\.1, from a file in this environment \(whole\.vsix\)\. Only install it if you trust this environment\./);
	assert.match(text, /Also installs from Open VSX: by-needed\.needed\. Not in Open VSX for these containers: by-nobody\.nobody/);
	assert.equal(await questions(), 1);
	assert.ok(await press("Don't Install"));
	const [first, second] = await answers;
	assert.match([first, second].join('\n'), /while another package is being installed/);
	assert.match([first, second].join('\n'), /Somebody has decided that by-loader\.loader does not replace itself/);
	assert.match(await shop.command('by-loader.ask', 'changed'), /Somebody has decided/);
	assert.match(await shop.command('by-loader.askWithOne', 'whole'), /Somebody has decided/);
	assert.equal(await questions(), 0);
	assert.equal(await kept(), 0);
	assert.equal(await shop.command('by-loader.version'), '2.0.0');
});

test('what comes is what somebody was asked about, also if the file changes meanwhile', async () => {
	await reload(shop, '2.0.0');
	const answer = shop.command('by-loader.ask', 'whole');
	await until('the question', async () => await questions() === 1);
	await copy('whole', files.changed);
	assert.ok(await press('Install in This Environment'));
	assert.equal(await answer, 'done');
	await until('the whole one', async () => (await news(shop)).includes('The whole one runs with 2.0.1'), 60_000);
	await until('what it needs', async () => (await news(shop)).includes('The needed one runs'), 60_000);
	assert.equal(await kept(), 1);
});

test('it stays after the page has started again, and nobody has to start anything again for it', async () => {
	await reload(shop, '2.0.1');
	await shop.command('workbench.extensions.search', '@installed');
	const row = await until('its row', () => shop.page.evaluate(() => [...document.querySelectorAll('.extension-list-item')].find(one => one.innerText.includes('by-loader'))?.innerText));
	assert.doesNotMatch(row, /Restart Extensions/);
});

test('another project keeps the one from the store, and does not get what the other one has brought', async () => {
	const other = await openProject(home, { 'README.md': 'hello\n' }, undefined, 'elsewhere');
	try {
		await until('the loader', async () => await other.command('by-loader.version').catch(() => '') === '2.0.0', 90_000);
		await sleep(3000);
		assert.doesNotMatch(await news(other), /The whole one|The needed one/);
	} finally {
		await other.page.close();
	}
});

test('the next package needs a question again', async () => {
	const answer = shop.command('by-loader.ask', 'changed');
	await until('the question', async () => /with version 2\.0\.2/.test(await news(shop)));
	assert.ok(await press('Install in This Environment'));
	assert.equal(await answer, 'done');
	await until('the changed one', async () => await shop.command('by-loader.version').catch(() => '') === '2.0.2', 60_000);
	// The file of the first one goes.
	assert.equal(await kept(), 1);
	assert.match(await shop.command('by-loader.ask', 'old'), /is older than 2\.0\.2/);
});

test('it goes with its extension', async () => {
	await shop.command('workbench.extensions.uninstallExtension', 'by-loader.loader');
	await until('its file is gone', async () => await kept() === 0, 30_000);
	const installations = () => shop.log.filter(line => line.includes('Extension installed successfully: by-loader.loader')).length;
	const before = installations();
	// VS Code asks about the publisher only the first time.
	await shop.start('workbench.extensions.installExtension', 'by-loader.loader');
	await until('the one of the store', () => installations() > before, 60_000);
	// As in any VS Code, the one that ran stays until somebody presses the button on the page of the extension.
	assert.notEqual(await shop.command('by-loader.version'), '2.0.0');
	await shop.start('extension.open', 'by-loader.loader');
	await until('the button', () => shop.page.evaluate(() => {
		const button = [...document.querySelectorAll('.extension-editor .actions-container .action-label')].find(one => one.textContent.trim() === 'Restart Extensions' && one.checkVisibility());
		button?.click();
		return !!button;
	}), 30_000);
	let version;
	await until('the loader', async () => (version = await shop.command('by-loader.version').catch(() => '')) === '2.0.0', 60_000).catch(error => assert.fail(`Version ${version} runs. ${error.message}`));
});
