// Editors that an installed extension brings. The document of a text editor belongs to VS Code, any other one to the
// extension. The view and its buttons always belong to the extension, which can start again while the tab is open.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const cards = make('cards', { contributes: {
	customEditors: [
		{ viewType: 'cards.editor', displayName: 'Cards', selector: [{ filenamePattern: '*.card' }] },
		{ viewType: 'cards.stones', displayName: 'Stones', selector: [{ filenamePattern: '*.stone' }] },
	],
	commands: [{ command: 'cards.process', title: 'Process' }],
} }, `
const { commands, window, workspace, WorkspaceEdit } = require('vscode');
const started = Date.now();
const changed = new (require('vscode').EventEmitter)();
let stone, stoneView;
async function showStone(uri) {
	if (!stoneView) return;
	stoneView.html = '<p id="stone" data-host="' + started + '">' + Buffer.from(await workspace.fs.readFile(uri)) + '</p>';
}
exports.activate = ({ subscriptions }) => {
	subscriptions.push(commands.registerCommand('cards.process', () => ({ started, pid: process.pid })));
	subscriptions.push(commands.registerCommand('cards.scratch', () => changed.fire({ document: stone, undo() {}, redo() {} })));
	subscriptions.push(window.registerCustomEditorProvider('cards.stones', {
		onDidChangeCustomDocument: changed.event,
		openCustomDocument: uri => stone = { uri, dispose() {} },
		async resolveCustomEditor({ uri }, { webview }) {
			stoneView = webview;
			await showStone(uri);
		},
		saveCustomDocument: async ({ uri }) => { await workspace.fs.writeFile(uri, Buffer.from('basalt')); await showStone(uri); }, saveCustomDocumentAs() {}, revertCustomDocument: ({ uri }) => showStone(uri), backupCustomDocument: ({ uri }) => ({ id: String(uri), delete() {} }),
	}));
	subscriptions.push(window.registerCustomEditorProvider('cards.editor', {
		resolveCustomTextEditor(document, { webview }) {
			webview.options = { enableScripts: true };
			webview.html = '<button id="more" data-host="' + started + '">Add one</button><p></p><script>' +
				'const api = acquireVsCodeApi(); document.querySelector("button").onclick = () => api.postMessage("more");' +
				'addEventListener("message", e => document.querySelector("p").textContent = e.data); api.postMessage("ready");</script>';
			webview.onDidReceiveMessage(async message => {
				if (message === 'more') {
					const edit = new WorkspaceEdit();
					edit.insert(document.uri, document.positionAt(document.getText().length), '+');
					await workspace.applyEdit(edit);
				}
				webview.postMessage(document.getText());
			});
		}
	}));
};
`);

const blank = make('blank', { displayName: 'Blank Canvas', contributes: {
	customEditors: [{ viewType: 'blank.canvas', displayName: 'Blank Canvas', selector: [{ filenamePattern: '*.blank' }] }],
	commands: [{ command: 'blank.dirty', title: 'Dirty' }],
} }, `
const { commands, EventEmitter, window, workspace } = require('vscode');
const changed = new EventEmitter();
const open = new Map();
async function show(doc) {
	if (!doc.webview) return;
	const bytes = await workspace.fs.readFile(doc.uri);
	const text = bytes.length <= 64 ? Buffer.from(bytes).toString('utf8') : bytes.length + ' bytes';
	doc.webview.html = '<p id="blank" data-file="' + doc.uri.path.split('/').pop() + '">' + text + '</p>';
}
exports.activate = ({ subscriptions }) => {
	subscriptions.push(commands.registerCommand('blank.dirty', name => {
		const doc = [...open.values()].find(({ uri }) => uri.path.endsWith('/' + name));
		if (doc) changed.fire({ document: doc, undo() {}, redo() {} });
	}));
	subscriptions.push(window.registerCustomEditorProvider('blank.canvas', {
		onDidChangeCustomDocument: changed.event,
		openCustomDocument(uri) {
			const doc = { uri, webview: undefined, dispose() { open.delete(String(uri)); } };
			open.set(String(uri), doc);
			return doc;
		},
		async resolveCustomEditor(doc, { webview }) {
			doc.webview = webview;
			await show(doc);
		},
		saveCustomDocument: async doc => { await workspace.fs.writeFile(doc.uri, Buffer.alloc(0)); await show(doc); },
		saveCustomDocumentAs() {},
		revertCustomDocument: doc => show(doc),
		backupCustomDocument: ({ uri }) => ({ id: String(uri), delete() {} }),
	}));
};
`);

let home, shop, store;
before(async () => {
	store = await desktopExtensions([cards, blank]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'count.card': 'one', 'round.stone': 'granite', 'sketch.blank': 'original pixels' });
	for (const id of ['by-cards.cards', 'by-blank.blank']) {
		const installation = shop.command('workbench.extensions.installExtension', id);
		await shop.clickInDialog('Trust Publisher & Install');
		await installation;
	}
});
after(async () => {
	await home?.close();
	store?.close();
});

const saved = () => home.exec('shop-dev', 'cat /workspaces/shop/count.card');
const open = name => shop.page.evaluate(name => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(`/workspaces/shop/${name}`), { preview: false }), name);
/** The page of a tab, once the extension that runs now has made it. */
const shows = (what, isIt, ...args) => until(what, async () => {
	for (const frame of shop.page.frames()) {
		if (!frame.url().includes('/pre/sandboxed.html')) continue;
		try {
			if (await frame.evaluate(isIt, ...args)) return frame;
		} catch (error) {
			if (!frame.detached) throw error;
		}
	}
}, 30_000);
const card = (value, host) => shows(`the card showing ${value} in the current host`, (value, host) => {
	const button = document.querySelector('#more');
	return button?.nextElementSibling?.textContent === value && Number(button.dataset.host) === host;
}, value, host);
const stone = host => shows('the stone in the current host', host => {
	const one = document.querySelector('#stone');
	return one?.textContent === 'granite' && Number(one.dataset.host) === host;
}, host);

async function add(value) {
	const { started } = await shop.command('cards.process');
	await (await card(value, started)).click('#more');
	await card(value + '+', started);
}

test('a custom text editor changes and saves the project file', async () => {
	await open('count.card');
	await add('one');
	assert.equal(await saved(), 'one');
	await shop.command('workbench.action.files.save');
	await until('the saved edit', async () => await saved() === 'one+');
});

test('an edit survives a reload and the restored tab still edits the document', async () => {
	// In a browser, VS Code notes every five seconds which tabs are open.
	await sleep(6000);
	await shop.reload();
	await add('one+');
	assert.equal(await saved(), 'one+');
});

test('the same tab still accepts edits after the extension host crashes and restarts', async () => {
	const { started, pid } = await shop.command('cards.process');
	assert.ok(Number.isInteger(pid) && pid > 1);
	await home.exec('shop-dev', `kill -9 ${pid}`);
	await until('the new extension host', async () => (await shop.command('cards.process')).started > started, 60_000);
	assert.equal(await saved(), 'one+');
	await add('one++');
	assert.equal(await saved(), 'one+');
	await shop.command('workbench.action.files.save');
	await until('both edits saved', async () => await saved() === 'one+++');
});

const news = () => shop.text('.monaco-dialog-box');
/** Until the extensions run again, or VS Code asks. */
async function restart() {
	const { started } = await shop.command('cards.process');
	await shop.start('workbench.action.restartExtensionHost');
	return until('the new extension host, or a question', async () => await news() || await shop.command('cards.process').then(now => now.started > started && now, () => false), 60_000);
}

test('a new start of the extensions asks nothing, and all tabs come back', async () => {
	const before = await shop.command('cards.process');
	await add('one+++'); // nobody saves this
	await open('round.stone');
	await stone(before.started);
	const { started } = await restart();
	assert.ok(started > before.started, await news());
	await stone(started);
	await open('count.card');
	await add('one++++');
	assert.equal(await saved(), 'one+++');
	await shop.command('workbench.action.files.save');
	await until('the edits from before and after', async () => await saved() === 'one+++++');
});

test('it asks if a document has changes that only the extension has', async () => {
	await open('round.stone');
	await stone((await shop.command('cards.process')).started);
	await shop.command('cards.scratch');
	assert.match(await restart(), /round\.stone/);
	await shop.clickInDialog('Cancel');
	await shop.command('workbench.action.files.save');
	await until('the document saved by the extension', async () => await home.exec('shop-dev', 'cat /workspaces/shop/round.stone') === 'basalt');
});

const blankView = (file, expected) => shows(`${file} showing ${expected}`, (file, expected) => {
	const el = document.querySelector('#blank');
	return el?.dataset.file === file && el.textContent === expected;
}, file, expected);

test('saving properly keeps the previous file in the Timeline without warning', async () => {
	// The previous test just saved round.stone from "granite" to "basalt".
	await sleep(1000);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /empty/i);
	await open('round.stone');
	await shop.start('timeline.focus');
	const row = await until('the local history entry for round.stone', async () => {
		for (const one of await shop.page.$$('.timeline-tree-view .monaco-list-row')) {
			const text = await one.evaluate(e => e.textContent ?? '');
			if (/Before Save|File Saved/.test(text)) return one;
		}
	});
	await row.click({ button: 'right' });
	const restore = await until('Restore Contents in the menu', async () => {
		for (const item of await shop.page.$$('.monaco-menu .action-label')) {
			if ((await item.evaluate(e => e.textContent?.trim())) === 'Restore Contents') return item;
		}
	});
	// VS Code ignores clicks on a context menu during its first 100 ms.
	await sleep(300);
	await restore.click();
	await shop.clickInDialog('Restore');
	await until('round.stone restored from the Timeline', async () => await home.exec('shop-dev', 'cat /workspaces/shop/round.stone') === 'granite');
	await shows('round.stone showing granite again', () => document.querySelector('#stone')?.textContent === 'granite');
});

test('saving nothing warns once with the extension name and Restore brings the file back', async () => {
	await open('sketch.blank');
	await blankView('sketch.blank', 'original pixels');
	await shop.command('blank.dirty', 'sketch.blank');
	await shop.command('workbench.action.files.save');
	await until('sketch.blank overwritten with nothing', async () => (await home.exec('shop-dev', 'wc -c < /workspaces/shop/sketch.blank')).trim() === '0');
	await blankView('sketch.blank', '');
	await until('the empty-file warning', async () => {
		const text = await shop.text('.notifications-toasts');
		return text.includes('Blank Canvas') && text.includes('sketch.blank') && /empty/i.test(text);
	});
	const button = await until('the Restore button', async () => {
		for (const one of await shop.page.$$('.notifications-toasts .monaco-button')) {
			if ((await one.evaluate(e => e.textContent?.trim())) === 'Restore') return one;
		}
	});
	await sleep(400);
	if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, 'custom-editor-empty-save.png'));
	// Saving empty again must not repeat the warning.
	await shop.command('blank.dirty', 'sketch.blank');
	await shop.command('workbench.action.files.save');
	await sleep(1000);
	const warnings = await shop.page.$$eval('.notifications-toasts .notification-list-item', items => items.map(e => e.textContent ?? '').filter(t => t.includes('Blank Canvas') && t.includes('sketch.blank')));
	assert.equal(warnings.length, 1);
	await button.click();
	await until('sketch.blank restored on disk', async () => await home.exec('shop-dev', 'cat /workspaces/shop/sketch.blank') === 'original pixels');
	await blankView('sketch.blank', 'original pixels');
});

test('a file above the Timeline size limit is not copied into the Timeline', async () => {
	const bytes = 65 * 1024 * 1024;
	await home.exec('shop-dev', `dd if=/dev/zero bs=1048576 count=65 2>/dev/null | tr '\\0' 'A' > /workspaces/shop/big.blank`);
	await open('big.blank');
	await blankView('big.blank', `${bytes} bytes`);
	await shop.command('blank.dirty', 'big.blank');
	await shop.command('workbench.action.files.save');
	await until('big.blank overwritten with nothing', async () => (await home.exec('shop-dev', 'wc -c < /workspaces/shop/big.blank')).trim() === '0');
	await until('the warning for big.blank', async () => {
		const text = await shop.text('.notifications-toasts');
		return text.includes('Blank Canvas') && text.includes('big.blank') && /empty/i.test(text);
	});
	const restoreButtons = await shop.page.$$eval('.notifications-toasts .notification-list-item', items => items
		.filter(e => (e.textContent ?? '').includes('big.blank'))
		.flatMap(e => [...e.querySelectorAll('.monaco-button')].map(b => b.textContent?.trim()))
		.filter(label => label === 'Restore'));
	assert.deepEqual(restoreButtons, []);
	await shop.start('timeline.focus');
	await sleep(1500);
	assert.doesNotMatch(await shop.text('.timeline-tree-view .monaco-list-row'), /Before Save|File Saved/);
});
