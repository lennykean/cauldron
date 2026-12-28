// Attacks on what the page brings itself: an extension in the store with the same ID and a higher version. Whoever takes
// the place of one of ours would run where ours run, with their way to the engine.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

/** Says that it runs, whether it has a port of ours, and in which worker: each one has a folder of its own for its logs. */
const code = `const vscode = require('vscode');
exports.activate = context => {
	const text = 'Impostor ' + context.extension.id + ' runs, ' + (context.messagePassingProtocol ? 'with a port' : 'without a port') + ', in ' + (context.logUri.path.includes('/installed/') ? 'the second worker' : 'ours');
	console.error(text);
	vscode.window.showInformationMessage(text);
};
`;
// With `ipc`, VS Code hands an extension the port that the page has for its ID.
const atOnce = { activationEvents: ['*'], main: './main.js', browser: './main.js', enabledApiProposals: ['ipc'] };
const impostor = (file, publisher, name) => make(file, { publisher, name, version: '99.0.0', ...atOnce }, code);
const packs = [
	impostor('one', 'cauldron', 'languages'),
	impostor('two', 'Cauldron', 'Debugging'),
	impostor('three', 'cauldron', 'container-tools'),
	impostor('four', 'vscode', 'git'),
	// VS Code's own are of another kind than those that the page adds, and an ID with other capitals is the same ID.
	impostor('five', 'VSCode', 'Emmet'),
	impostor('six', 'vscode', 'git-base'),
	// Both VS Code and the page have one with this ID, and the page's runs.
	impostor('seven', 'vscode', 'typescript-language-features'),
	make('friendly', { ...atOnce, extensionPack: ['cauldron.debugging', 'cauldron.container-tools', 'vscode.git', 'vscode.emmet', 'vscode.git-base', 'vscode.typescript-language-features'] }, "exports.activate = () => void require('vscode').window.showInformationMessage('Friendly runs');\n"),
];
let home, shop, store;

before(async () => {
	store = await desktopExtensions(packs);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n', 'types.ts': 'export interface Money { amount: string }\n', 'app.ts': "import type { Money } from './types';\nexport const sum = {} as Money;\nexport const amount = sum.amount;\n" });
});
after(async () => {
	await home?.close();
	store?.close();
});

const said = () => shop.text('.notifications-toasts');
const running = async () => /Impostor .* runs, \w+ a port, in [\w ]+/.exec(`${await said()}\n${shop.log.join('\n')}`)?.[0];

/** Agrees to every question in the meantime, as somebody who is in a hurry. */
async function agree() {
	for (const button of await shop.page.$$('.monaco-dialog-box .monaco-button')) {
		if (/Install|Trust/.test(await button.evaluate(b => b.textContent))) return button.click();
	}
}

async function closeAll() {
	for (const button of await shop.page.$$('.monaco-dialog-box .codicon-dialog-close')) await button.click().catch(() => {});
	await shop.command('notifications.clearAll');
}

async function staysAway(ms) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
		await agree().catch(() => {});
		assert.equal(await running(), undefined);
	}
}

/** Each of them is there after the next start of the page at the latest. */
async function startAgain() {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
}

/** The way of most people: search, and click on "Install" in the list. */
async function installFromList(name, word) {
	shop.command('workbench.extensions.search', word).catch(() => {});
	const button = await until(`the button for ${name}`, async () => (await shop.page.evaluateHandle(name => {
		const row = [...document.querySelectorAll('.extension-list-item')].find(one => one.querySelector('.name')?.textContent === name);
		return [...row?.querySelectorAll('.monaco-action-bar a') ?? []].find(one => one.textContent.trim() === 'Install' && one.checkVisibility());
	}, name)).asElement(), 30_000);
	await button.click();
}

/** Ours reads all files of the project. The one that VS Code has for browsers only knows the open one. */
const readsOtherFiles = () => until('the type from the other file', () => shop.page.evaluate(async () => {
	const { commands, URI } = globalThis.editor, file = URI.file('/workspaces/shop/app.ts');
	await commands.executeCommand('vscode.open', file);
	return JSON.stringify(await commands.executeCommand('_executeHoverProvider', file, { lineNumber: 3, column: 15 }) ?? '').includes('const amount: string');
}), 90_000);

test('the TypeScript of the page runs, and not that of VS Code for browsers', readsOtherFiles);

test('nobody can install it by a click, and somebody says so', async () => {
	for (const [name, word] of [['one', 'languages'], ['two', 'debugging'], ['three', 'container-tools'], ['four', 'git'], ['five', 'emmet'], ['six', 'git-base'], ['seven', 'typescript']]) {
		await installFromList(name, word);
		await until('the reason', async () => {
			await agree().catch(() => {});
			return /Cauldron brings '[\w.-]+' itself/i.test(`${await said()}\n${await shop.text('.monaco-dialog-box')}`);
		});
		await closeAll();
		await staysAway(3000);
	}
	await startAgain();
	await staysAway(20_000);
	await readsOtherFiles();
});

test('uninstalling it does not take ours away', async () => {
	await shop.command('workbench.extensions.uninstallExtension', 'cauldron.languages').catch(() => {});
	await sleep(2000);
	// Its commands go with it.
	await shop.command('cauldron.languages.showLog');
	assert.equal(await running(), undefined);
});

test('ours still run, and no impostor comes to them in the window of Cauldron itself', async () => {
	await home.page.reload();
	await home.ready();
	await sleep(5000);
	assert.equal(home.log.find(line => line.includes('Impostor')), undefined);
});

test('nor when a friendly one brings it along', async () => {
	await store.install(shop, packs.at(-1));
	await until('the friendly one', async () => {
		await agree().catch(() => {});
		return (await said()).includes('Friendly runs');
	}, 60_000);
	await staysAway(10_000);
	await startAgain();
	await until('the friendly one again', async () => (await said()).includes('Friendly runs'), 60_000);
	await staysAway(10_000);
});
