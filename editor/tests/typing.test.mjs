// What an installed extension shows does not take the keyboard from somebody who types, whichever way it shows it. In all
// other cases it gets it, as in VS Code on a computer. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

/** Each way to show something, and what is there then. */
const WAYS = {
	panel: '.tab[aria-label^="Panel"]',
	document: '.tab[aria-label^="other.txt"]',
	command: '.tab[aria-label^="third.txt"]',
	notebook: '.tab[aria-label^="page.typingbook"]',
	view: '.pane-header[aria-label*="Typing View"]',
	views: '.pane-header[aria-label*="Typing View"]',
	focus: '.pane-header[aria-label*="Typing View"]',
};
const commands = ['show', 'later', 'slow'].map(name => ({ command: `typing.${name}`, title: `Typing Test: ${name}` }));
const pack = make('typing', {
	contributes: {
		commands,
		viewsContainers: { activitybar: [{ id: 'typing', title: 'Typing', icon: 'media/icon.svg' }] },
		views: { typing: [{ id: 'typing.view', name: 'Typing View', type: 'webview' }] },
		notebooks: [{ type: 'typing-book', displayName: 'Typing Book', selector: [{ filenamePattern: '*.typingbook' }] }],
		customEditors: [{ viewType: 'typing.drawing', displayName: 'Typing Drawing', selector: [{ filenamePattern: '*.typingdraw' }] }],
	},
	activationEvents: ['onStartupFinished'],
	files: { 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>' },
}, `const vscode = require('vscode');
const { commands, window, workspace, Uri } = vscode;
const html = '<input autofocus>';
const file = name => Uri.joinPath(workspace.workspaceFolders[0].uri, name);
const pause = ms => new Promise(done => setTimeout(done, ms));
let view, answer;
const ways = {
	panel: () => { window.createWebviewPanel('typing', 'Panel', vscode.ViewColumn.Active, { enableScripts: true }).webview.html = html; },
	document: () => window.showTextDocument(file('other.txt')),
	command: () => commands.executeCommand('vscode.open', file('third.txt')),
	notebook: async () => window.showNotebookDocument(await workspace.openNotebookDocument(file('page.typingbook'))),
	view: () => view.show(),
	views: () => commands.executeCommand('workbench.view.extension.typing'),
	focus: () => commands.executeCommand('typing.view.focus'),
	question: async () => { answer = await window.showWarningMessage('Really?', { modal: true }, 'Yes'); },
};
exports.activate = ({ subscriptions }) => subscriptions.push(
	commands.registerCommand('typing.show', async (way = 'panel') => { await ways[way](); }),
	commands.registerCommand('typing.later', (way, ms) => { setTimeout(ways[way], ms); }),
	commands.registerCommand('typing.answer', () => answer),
	commands.registerCommand('typing.slow', async (ms = 12000) => { await pause(ms); ways.panel(); }),
	window.registerWebviewViewProvider('typing.view', { resolveWebviewView: made => { view = made; made.webview.html = html; } }),
	workspace.registerNotebookSerializer('typing-book', {
		deserializeNotebook: data => new vscode.NotebookData([new vscode.NotebookCellData(1, new TextDecoder().decode(data), 'markdown')]),
		serializeNotebook: () => new Uint8Array(),
	}),
	window.registerCustomEditorProvider('typing.drawing', {
		openCustomDocument: uri => ({ uri, dispose() {} }),
		resolveCustomEditor: (_, panel) => { panel.webview.html = html; },
	}),
);
`);
let home, shop, store;

/** What has the keyboard: the terminal, a view, or a notebook. */
const keyboard = () => shop.page.evaluate(() => {
	const { activeElement } = document;
	if (activeElement.matches('.xterm-helper-textarea')) return 'terminal';
	if (activeElement.matches('iframe.webview')) return 'view';
	return activeElement.closest('.notebook-editor') ? 'notebook' : activeElement.closest('.editor-instance') ? 'file' : activeElement.className;
});
const terminal = () => shop.text('.terminal-wrapper.active .xterm-rows > div');
const type = text => shop.page.keyboard.type(text, { delay: 60 });
const has = way => shop.page.$(WAYS[way]);
/** The person goes to the shell, where a line waits that they go on with. */
async function inTerminal() {
	const { x, y } = await (await shop.page.$('.terminal-wrapper.active .xterm-screen')).boundingBox();
	await shop.page.mouse.click(x + 40, y + 5);
	await until('the keyboard', async () => await keyboard() === 'terminal');
	await shop.press('Control', 'c');
}
async function cleanUp() {
	await shop.command('workbench.action.closeAllEditors');
	await shop.command('workbench.view.explorer');
}
/** Chooses a command as people do. */
async function choose(title) {
	await shop.page.keyboard.press('F1');
	await until('the list of commands', () => shop.page.$('.quick-input-widget input:focus'));
	await type(title);
	await until(title, async () => (await shop.text('.quick-input-list .monaco-list-row.focused')).includes(title));
	await shop.page.keyboard.press('Enter');
}

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	const files = Object.fromEntries(['own.txt', 'other.txt', 'third.txt', 'page.typingbook', 'plan.typingdraw'].map(name => [name, `in ${name}\n`]));
	shop = await openProject(home, files);
	await store.install(shop, pack);
	await until('its commands', () => shop.command('typing.show', 'views').then(() => true, () => false), 60_000);
	await until('its view', () => has('view'));
	await cleanUp();
});
after(async () => {
	await home?.close();
	store?.close();
});

for (const way of Object.keys(WAYS)) {
	test(`${way}: whoever types in the terminal goes on, and sees it`, async () => {
		await cleanUp();
		await inTerminal();
		await shop.command('typing.later', way, 1500);
		const words = `${way} abcdefghijklmnopqrstuvwxyz `.repeat(2);
		await type(`echo ${words}`);
		await until('what the extension shows', () => has(way));
		await type('end');
		assert.equal(await keyboard(), 'terminal');
		if (way === 'notebook') {
			// VS Code asks this once for each notebook. The question has waited, and gives the keyboard back.
			await shop.clickInDialog('Open Notebook');
			await until('the keyboard', async () => await keyboard() === 'terminal');
		}
		const said = `echo ${words}end`.replaceAll(' ', '');
		await until('all letters', async () => (await terminal()).replaceAll(/\s/g, '').includes(said), 5000)
			.catch(async () => assert.fail(`letters are missing: ${await terminal()}`));
	});

	test(`${way}: whoever asks for it gets into it`, async () => {
		await cleanUp();
		await inTerminal();
		await type('echo');
		await shop.command('typing.show', way);
		await until('the keyboard there', async () => !['terminal', ''].includes(await keyboard()), 10_000)
			.catch(async () => assert.fail(`the keyboard is still here: ${await keyboard()}`));
	});
}

test('a question of an extension waits until somebody has stopped, and no space answers it', async () => {
	await cleanUp();
	await inTerminal();
	await shop.command('typing.later', 'question', 1000);
	await type('echo a b c d e f g h i j k l m n o p q r s t');
	assert.equal(await keyboard(), 'terminal');
	assert.match(await terminal(), /echo a b c d e f g h i j k l m n o p q r s t/);
	assert.equal(await shop.command('typing.answer'), undefined);
	await shop.clickInDialog('Yes');
	assert.equal(await until('the answer', () => shop.command('typing.answer')), 'Yes');
});

test('in a file, the letters stay in it, and the other one opens beside it', async () => {
	await cleanUp();
	await shop.page.evaluate(() => { void globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file('/workspaces/shop/own.txt')); });
	await until('the file', async () => (await shop.text('.editor-instance .view-lines')).includes('in own.txt'));
	await shop.page.click('.editor-instance .view-line');
	await shop.command('typing.later', 'document', 1500);
	const letters = 'abcdefghijklmnopqrstuvwxyz'.repeat(2);
	await type(letters);
	await until('the other file', () => has('document'));
	await type('end');
	const texts = await shop.page.$$eval('.editor-instance .view-lines', all => all.map(it => it.textContent));
	assert.ok(texts.some(text => text.includes(`${letters}end`)), texts.join(' | '));
	assert.ok(texts.some(text => text.replaceAll('\u00a0', ' ').includes('in other.txt')), texts.join(' | '));
	await shop.command('workbench.action.files.revertAll').catch(() => {});
	await shop.command('undo');
	await shop.command('workbench.action.files.saveAll');
});

test('a person chooses a command that opens a view, and is in it', async () => {
	await cleanUp();
	await inTerminal();
	await type('echo');
	await choose('Typing Test: show');
	await until('the keyboard in the view', async () => await keyboard() === 'view');
});

test('a slow command still gets the keyboard if nobody has typed since', async () => {
	await cleanUp();
	await inTerminal();
	await type('echo');
	await choose('Typing Test: slow');
	await until('the keyboard in the view', async () => await keyboard() === 'view', 25_000);
});

test('and does not if somebody has gone on with something else', async () => {
	await cleanUp();
	await choose('Typing Test: slow');
	await inTerminal();
	await type('echo');
	// Longer than the pause after which nobody types any more. The command still runs.
	await until('the view', () => has('panel'), 25_000);
	await sleep(1000);
	assert.equal(await keyboard(), 'terminal');
});

test('whoever does not type any more loses nothing', async () => {
	await cleanUp();
	await inTerminal();
	await type('echo');
	await shop.page.evaluate(() => { void globalThis.editor.commands.executeCommand('typing.later', 'panel', 11_500); });
	await until('the keyboard in the view', async () => await keyboard() === 'view', 25_000);
});

for (const [file, place] of [['page.typingbook', 'notebook'], ['plan.typingdraw', 'view']]) {
	test(`${file} opens from the explorer, and has the keyboard`, async () => {
		await cleanUp();
		await inTerminal();
		await type('echo');
		const row = await until(file, () => shop.page.$(`.explorer-folders-view .monaco-list-row[aria-label^="${file}"]`));
		await row.click({ count: 2 });
		await until('the keyboard in it', async () => await keyboard() === place, 20_000)
			.catch(async () => assert.fail(`the keyboard is here: ${await keyboard()}`));
	});
}

describe('the list of containers, which opens by itself', () => {
	let window;
	before(async () => { window = await openPage(); });
	after(() => window?.close());
	const field = async () => (await window.webview('containers', 60_000)).waitForSelector('[role="combobox"]', { timeout: 30_000 });
	const written = async () => (await field()).evaluate(({ value }) => value);
	/** The extensions start again and open it once more, because no tab is there. */
	async function opensAgain() {
		await window.command('workbench.action.closeAllEditors');
		await until('no tab', async () => !await window.page.$('.tab'));
		await window.start('workbench.action.restartExtensionHost');
	}

	test('whoever has touched nothing types into its field', async () => {
		await field();
		await sleep(1000);
		await window.page.keyboard.type('postgres', { delay: 60 });
		assert.equal(await written(), 'postgres');
	});

	test('whoever types in a terminal while it opens goes on there', async () => {
		await window.command('workbench.action.closeAllEditors');
		await window.command('cauldron.newTerminal');
		await window.typeInTerminal('echo ');
		await opensAgain();
		let said = '';
		for (let i = 0; !await window.page.$('.tab') && i < 60; i++) {
			await window.page.keyboard.type(`w${i}-`, { delay: 60 });
			said += `w${i}-`;
		}
		await field();
		await sleep(1000);
		await window.page.keyboard.type('end', { delay: 60 });
		await until('all letters', async () => (await window.terminal()).replaceAll(/\s/g, '').includes(`echo${said}end`), 5000)
			.catch(async () => assert.fail(`letters are missing of ${said}end: ${await window.terminal()}`));
		assert.equal(await written(), '');
	});

	test('whoever only clicks into an empty window still gets the field', async () => {
		await window.command('workbench.action.togglePanel');
		await opensAgain();
		const { x, y, width, height } = await (await window.page.$('.part.editor')).boundingBox();
		await window.page.mouse.click(x + width / 2, y + height / 2);
		await field();
		await sleep(1000);
		await window.page.keyboard.type('redis', { delay: 60 });
		assert.equal(await written(), 'redis');
	});
});
