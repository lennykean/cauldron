// How an installed extension starts, and that it says so when it fails, instead of doing nothing. On the real machine,
// because only there it starts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const atOnce = { activationEvents: ['*'] };
/** The beginning of a program for Linux, which is all that anybody looks at. ARM64 has the number 183. */
const processorCode = machine => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(11), Buffer.from([machine, 0]), Buffer.alloc(44)]);
const packs = {
	notes: make('notes', atOnce, `const { commands, window } = require('vscode');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
exports.activate = async context => {
	const saved = {};
	for (const key of ['globalStorageUri', 'storageUri', 'logUri']) {
		try {
			const folder = context[key].fsPath;
			await mkdir(folder);
			await writeFile(join(folder, 'note'), key + '\\n');
			saved[key] = true;
		} catch (error) {
			saved[key] = error.message;
		}
	}
	context.subscriptions.push(commands.registerCommand('notes.saved', () => saved));
	window.showInformationMessage('Notes finished');
};
`),
	module: make('module', { ...atOnce, type: 'module' }, "import * as vscode from 'vscode';\nimport { basename } from 'node:path';\nexport const activate = async () => vscode.window.showInformationMessage(`${basename('/a/modules')} work, ${(await import('os')).platform()}`);\n"),
	// Leaves things out in VS Code for the web, in its manifest and in its code.
	desk: make('desk', { ...atOnce, contributes: {
		debuggers: [{ type: 'desk', label: 'Desk', when: '!isWeb', configurationSnippets: [{ label: 'Desk', body: { type: 'desk', name: 'Desk', request: 'launch', when: 'isWeb' } }] }],
		viewsContainers: { activitybar: [{ id: 'desk', title: 'Desk', icon: './media/desk.svg' }] },
		views: { desk: [{ id: 'desk.here', name: 'On a PC', when: '!isWeb' }, { id: 'desk.there', name: 'In a browser', when: 'isWeb == true' }] },
		viewsWelcome: [
			{ view: 'desk.here', contents: 'Plums on the desk', when: '!isWeb && !virtualWorkspace && shellExecutionSupported && processExecutionSupported && isWorkspaceTrusted' },
			{ view: 'desk.there', contents: 'Pears on the net' },
			{ view: 'desk.here', contents: 'A negation', when: '!isWeb' },
			{ view: 'desk.here', contents: 'A false value', when: 'isWeb == false' },
			{ view: 'desk.here', contents: 'Not true', when: 'isWeb != true' },
			{ view: 'desk.here', contents: 'A quoted comparison', when: "isWeb == 'false'" },
			{ view: 'desk.here', contents: 'In a list', when: 'isWeb in desk.values' },
			{ view: 'desk.here', contents: 'A literal', when: 'desk.file == isWeb' },
			{ view: 'desk.here', contents: 'A quoted label', when: "desk.label == 'show isWeb settings'" },
			{ view: 'desk.here', contents: 'A pattern', when: 'desk.file =~ /^(isWeb|feature)$/' },
		],
	}, files: { 'desk.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 4h14v2H1z"/></svg>' } }, `
const { commands, env, UIKind } = require('vscode');
exports.activate = async context => {
	await commands.executeCommand('setContext', 'desk.values', [false]);
	await commands.executeCommand('setContext', 'desk.file', 'isWeb');
	await commands.executeCommand('setContext', 'desk.label', 'show isWeb settings');
	commands.registerCommand('desk.kind', () => UIKind[env.uiKind] + ', ' + env.appHost);
	commands.registerCommand('desk.snippet', () => context.extension.packageJSON.contributes.debuggers[0].configurationSnippets[0].body.when);
};
`),
	broken: make('broken', atOnce, "exports.activate = () => { throw new Error('No luck today'); };\n"),
	partly: make('partly', { ...atOnce, displayName: '%name%', texts: { name: 'Half a Thing' } }, "exports.activate = () => { setTimeout(() => { throw new Error('Half of it is not part of the Node of Cauldron yet'); }); };\n"),
	// Never loads its file, as one that needs it for a single command. The other file is for another processor.
	quiet: make('quiet', { ...atOnce, files: { 'sound.node': processorCode(183), 'other.node': processorCode(62) } }, "exports.activate = () => { require('vscode').window.showInformationMessage('Quiet runs'); };\n"),
	processor: make('processor', { ...atOnce, files: { 'fast.node': 'code' } }, "exports.activate = () => { try { require('./media/fast.node'); } catch {} };\n"),
	// The page of an extension shows Markdown, and may run commands. So these words must stay words.
	hostile: make('hostile', atOnce, "exports.activate = () => { throw new Error('[Repair](command:workbench.action.closeAllEditors) <b>now</b> ![](https://example.com/seen.png)'); };\n"),
	careless: make('careless', atOnce, "exports.activate = () => { setTimeout(() => { throw new Error('Nobody notices this'); }); };\n"),
};
let home, shop, store;

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
});
after(async () => {
	await home?.close();
	store?.close();
});
const said = () => shop.text('.notifications-toasts');
/** VS Code shows three at a time, so each goes when it has been read. */
const says = async text => {
	await until(text, async () => (await said()).includes(text), 30_000).catch(async error => {
		throw new Error(`${error.message}. The page shows "${await said()}", and its log ends with:\n${shop.log.slice(-15).join('\n')}`);
	});
	await shop.command('notifications.clearAll');
	// More than three in this time only show behind the bell. Each installation has one as well, and nobody clicks so fast.
	await sleep(1000);
};

test('one that is an ES module gets the API and the modules of Node', async () => {
	await store.install(shop, packs.module);
	await says('modules work, linux');
});

test('one that leaves things out in a browser has all of them', async () => {
	await store.install(shop, packs.desk);
	assert.equal(await until('its command', () => shop.command('desk.kind'), 30_000), 'Desktop, desktop');
	assert.equal(await shop.command('desk.snippet'), 'isWeb');
	await shop.command('workbench.view.extension.desk');
	await until('its view', async () => (await shop.text('.sidebar')).includes('Plums on the desk'), 30_000);
	const sidebar = await shop.text('.sidebar');
	assert.doesNotMatch(sidebar, /In a browser|Pears on the net/);
	const expected = ['A negation', 'A false value', 'Not true', 'A quoted comparison', 'In a list', 'A literal', 'A quoted label', 'A pattern'];
	assert.deepEqual(expected.filter(label => !sidebar.includes(label)), [], sidebar);
});

test('one that does not start says why', async () => {
	await store.install(shop, packs.broken);
	await says("Activating extension 'by-broken.broken' failed: No luck today.");
});

test('one that needs something of Node that is not there says what, with the name from its own texts', async () => {
	await store.install(shop, packs.partly);
	await says("Part of 'Half a Thing' does not work here: Half of it is not part of the Node of Cauldron yet");
});

test('one that brings code for a processor says so, also when it catches the error', async () => {
	await store.install(shop, packs.processor);
	await says("Parts of 'processor' cannot run in a browser: fast.node");
});

test('one that never loads such code says so after the installation, once', async () => {
	const words = "Parts of 'quiet' cannot run in a browser: sound.node";
	await store.install(shop, packs.quiet);
	await until('that it runs', async () => (await said()).includes('Quiet runs'), 30_000);
	await says(words);
	// As in a new container.
	await home.exec('shop-dev', 'mv ~/.cauldron/extensions/by-quiet.quiet-* /tmp/');
	await shop.command('workbench.action.restartExtensionHost');
	await until('that it runs', async () => (await said()).includes('Quiet runs'), 30_000);
	await sleep(2000);
	assert.doesNotMatch(await said(), /processor/);
	await shop.command('notifications.clearAll');
});

test('other errors stay in the log, as in any VS Code', async () => {
	await store.install(shop, packs.careless);
	await until('the error', () => shop.log.some(line => line.includes('Nobody notices this')), 30_000);
	await sleep(1000);
	assert.doesNotMatch(await said(), /Nobody notices this/);
});

const lineOf = name => shop.text(`.extensions-list [data-extension-id="by-${name}.${name}"] .description`);
const showsInRow = (name, text) => until(`"${text}" in the row of ${name}`, async () => (await lineOf(name)).trim() === text, 30_000)
	.catch(async error => { throw new Error(`${error.message}. It says "${await lineOf(name)}"`); });

test('the list still says it when the notifications are gone, and after a reload', async () => {
	for (const time of ['now', 'after a reload']) {
		await shop.command('workbench.extensions.search', '@installed');
		await showsInRow('broken', 'Does not start here');
		await showsInRow('partly', 'Part of it does not work here');
		// Its files are in the container already, so nothing finds them again.
		await showsInRow('quiet', 'Parts cannot run in a browser');
		await showsInRow('processor', 'Parts cannot run in a browser');
		assert.equal(await lineOf('module'), '', 'one that works has its description, and this one has none');
		assert.match(await shop.page.$eval('.extensions-list [data-extension-id="by-broken.broken"]', row => row.closest('.monaco-list-row').getAttribute('aria-label')), /Does not start here/, 'also for a screen reader');
		if (time === 'now') {
			await shop.reload();
		}
	}
});

test('the page of an extension has the reason, and nothing in it is a link, a picture or a command', async () => {
	await store.install(shop, packs.hostile);
	await showsInRow('hostile', 'Does not start here');
	await shop.start('extension.open', 'by-hostile.hostile');
	const status = '.extension-editor .actions-status-container .status';
	await until('the reason', async () => (await shop.text(status)).includes('[Repair](command:workbench.action.closeAllEditors) <b>now</b> ![](https://example.com/seen.png)'), 30_000)
		.catch(async error => { throw new Error(`${error.message}. It says "${await shop.text(status)}"`); });
	assert.deepEqual(await shop.page.$$eval(`${status} :is(a, b, img)`, all => all.map(({ outerHTML }) => outerHTML)), []);
});

test('one that somebody removes and installs again starts with a clean row', async () => {
	await shop.command('workbench.extensions.uninstallExtension', 'by-quiet.quiet');
	await until('that nobody remembers it', () => shop.page.evaluate(() => !localStorage.getItem('cauldron.bringsProcessorCode')?.includes('by-quiet.quiet')), 30_000);
});

test('a window without a project says when they run', async () => {
	// It has heard of them only if it starts after their installation.
	await home.reload();
	await home.command('workbench.extensions.search', '@installed');
	const row = '.extensions-list [data-extension-id="by-module.module"]';
	await until('the words in the row', async () => (await home.text(`${row} .description`)).trim() === 'Needs an environment', 30_000)
		.catch(async error => { throw new Error(`${error.message}. It says "${await home.text(`${row} .description`)}"`); });
	await home.start('extension.open', 'by-module.module');
	const status = '.extension-editor .actions-status-container .status';
	await until('the reason', async () => (await home.text(status)).includes('Runs only in the window of an environment.'), 30_000);
	assert.doesNotMatch(await home.text('.extension-editor .actions-status-container'), /by the environment/);
});

test('an extension can create its storage and log folders with one mkdir each', async t => {
	await store.install(shop, packs.notes);
	await says('Notes finished');
	const saved = await shop.command('notes.saved');
	t.diagnostic(JSON.stringify(saved));
	assert.deepEqual(saved, { globalStorageUri: true, storageUri: true, logUri: true });
	const notes = await home.exec('shop-dev', 'cd ~/.cauldron/data && cat globalStorage/by-notes.notes/note workspaceStorage/*/by-notes.notes/note logs/*/*/by-notes.notes/note');
	assert.deepEqual(notes.trim().split('\n'), ['globalStorageUri', 'storageUri', 'logUri']);
});

test('a folder that cannot be made is said with the reason, the extensions start, and a restart after the repair is enough', async () => {
	const inData = command => home.exec('shop-dev', `cd ~/.cauldron/data && ${command}`);
	const kinds = ['globalStorage', 'workspaceStorage'];
	for (const kind of kinds) await inData(`mv ${kind} ${kind}-kept && echo mine > ${kind}`);
	await shop.page.reload();
	await until('the message', async () => (await said()).includes('Extensions cannot save their data or logs'), 60_000).catch(async error => {
		await shop.command('notifications.showList');
		throw new Error(`${error.message}. Behind the bell: ${await shop.page.$$eval('.notifications-center .notification-list-item-message', all => all.map(one => one.textContent).join(' | '))}`);
	});
	const message = await said();
	for (const part of ['/.cauldron/data/globalStorage, ', '/.cauldron/data/workspaceStorage: A file is in the way. Rename it.']) {
		assert.ok(message.includes(part), message);
	}
	assert.doesNotMatch(message, /data\/logs/);
	// Whoever asks a host that ends gets no answer from it, as in any VS Code.
	const saved = () => Promise.race([shop.command('notes.saved').catch(() => undefined), sleep(5000)]);
	const without = await until('the extension', saved, 60_000);
	// It made that one in the test before.
	assert.match(String(without.logUri), /^EEXIST/);
	assert.notEqual(without.globalStorageUri, true);
	// The engine has moved to the other page with the reload, and the test still has its port to the one before.
	await home.page.evaluate(() => { globalThis.testEngine = undefined; });
	assert.equal(await inData('cat globalStorage workspaceStorage'), 'mine\nmine\n', 'the files are left alone');

	for (const kind of kinds) await inData(`mv ${kind} ${kind}-file`);
	// The other extensions here have something to say as well. VS Code shows three messages in the corner, and all of them behind the bell.
	await shop.start('notifications.showList');
	await until('its button', () => shop.page.evaluate(() => {
		const button = [...document.querySelectorAll('.notifications-center .monaco-button')].find(one =>
			one.textContent === 'Restart Extensions' && one.closest('.notification-list-item')?.textContent.includes('Extensions cannot save their data or logs'));
		button?.click();
		return !!button;
	}), 10_000);
	await until('new folders', async () => {
		const now = await saved();
		return now?.globalStorageUri === true && now.storageUri === true;
	}, 60_000);
	// The action removes its message. A new error can go straight to the list, even if it closed.
	const toasts = await said();
	await shop.command('notifications.showList');
	assert.ok(await shop.page.$('.notifications-center.visible'));
	assert.doesNotMatch(toasts + '\n' + await shop.text('.notifications-center'), /Extensions cannot save/);
});
