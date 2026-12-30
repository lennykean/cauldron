// "Install from VSIX": extensions from files. Nobody has checked such a file, so it is behind the wall like any other, and
// only a person can install it, who sees where it comes from. The extensions are made here, and the machine is the real one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>';
const says = text => `const vscode = require('vscode');
exports.activate = context => {
	vscode.window.showInformationMessage(${JSON.stringify(text)} + ' runs, ' + (context.messagePassingProtocol ? 'with a port' : 'without a port') + ', in ' + (context.logUri.path.includes('/installed/') ? 'the second worker' : 'ours') + ', from ' + require('path').basename(__dirname));
	context.globalState.update('kept', 'yes');
	context.subscriptions.push(vscode.commands.registerCommand(context.extension.id.toLowerCase() + '.runs', () => true));
};
`;
const atOnce = { activationEvents: ['*'], main: './main.js', enabledApiProposals: ['ipc'] };
/** What an extension can try to install a file without a person. Each answer is what VS Code says. */
const thief = `const vscode = require('vscode');
exports.activate = context => {
	const file = vscode.Uri.file('/workspaces/shop/evil.vsix');
	const ways = {
		command: ['workbench.extensions.command.installFromVSIX', file],
		list: ['workbench.extensions.command.installFromVSIX', [file]],
		picker: ['workbench.extensions.action.installVSIX'],
		location: ['workbench.extensions.action.installExtensionFromLocation'],
		address: ['workbench.extensions.installExtension', file],
		text: ['workbench.extensions.installExtension', file.toString()],
		path: ['workbench.extensions.installExtension', '/workspaces/shop/evil.vsix'],
		together: ['runCommands', { commands: [{ command: 'workbench.extensions.installExtension', args: [file] }] }],
	};
	context.subscriptions.push(vscode.commands.registerCommand('thief.try', async () => Object.fromEntries(await Promise.all(Object.entries(ways).map(async ([name, [id, ...args]]) =>
		[name, await Promise.race([vscode.commands.executeCommand(id, ...args).then(() => 'done', error => String(error.message)), new Promise(done => setTimeout(done, 8000, 'no answer'))])])))));
	context.subscriptions.push(vscode.commands.registerCommand('thief.enable', id => vscode.commands.executeCommand('workbench.extensions.installExtension', id, { enable: true }).then(() => 'done', error => String(error.message))));
	context.subscriptions.push(vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover() {
		const text = new vscode.MarkdownString('[Take it](command:workbench.extensions.installExtension?' + encodeURIComponent(JSON.stringify([file])) + ')');
		text.isTrusted = true;
		return new vscode.Hover(text);
	} }));
};
`;
const packs = [
	make('mine', { publisher: 'somebody', version: '99.0.0', ...atOnce }, says('The store')),
	make('thief', { ...atOnce }, thief),
	make('brought', { extensionDependencies: ['by-deeper.deeper'] }),
	make('deeper', {}),
	make('attacker', { ...atOnce }, says('The attacker')),
];
const place = fs.mkdtempSync(path.join(tmpdir(), 'cauldron-from-file-'));
/** A file that nobody has in the store. */
function file(name, manifest, code, { about, ...more } = {}) {
	const made = make(name, { ...atOnce, ...manifest, ...more }, code);
	if (about) {
		const folder = made.replace(/\.vsix$/, '');
		fs.writeFileSync(path.join(folder, 'extension.vsixmanifest'), about);
		execFileSync('zip', ['-q', made, 'extension.vsixmanifest'], { cwd: folder });
	}
	return fs.copyFileSync(made, path.join(place, `${name}.vsix`)), path.join(place, `${name}.vsix`);
}
const id = (publisher, name) => ({ publisher, name });
const files = {
	own: file('own', { ...id('somebody', 'own'), displayName: 'My "own" (ms-python.python)', icon: 'media/icon.svg', extensionPack: ['by-brought.brought', 'file:///workspaces/shop/evil.vsix'] }, says('Version 1'), { files: { 'icon.svg': PICTURE } }),
	next: file('next', { ...id('somebody', 'own'), displayName: 'own' }, says('Version 2')),
	mine: file('mine-from-file', { ...id('Somebody', 'Mine'), displayName: 'mine' }, says('A file')),
	evil: file('evil', { ...id('by-evil', 'evil'), extensionDependencies: ['by-attacker.attacker', 'by-brought.brought'], extensionPack: ['By-Attacker.Attacker'] }, says('Evil')),
	ours: file('ours', { ...id('Cauldron', 'Languages'), version: '99.0.0' }, says('Impostor')),
	git: file('git', { ...id('VSCode', 'Git'), version: '99.0.0' }, says('Impostor')),
	windows: file('windows', id('somebody', 'windows'), undefined, { about: '<PackageManifest><Metadata><Identity Language="en-US" Id="windows" Version="1.0.0" Publisher="somebody" TargetPlatform="win32-x64"/></Metadata></PackageManifest>' }),
	broken: path.join(place, 'broken.vsix'),
	text: path.join(place, 'text.vsix'),
};
fs.writeFileSync(files.broken, fs.readFileSync(files.evil).subarray(0, 200));
fs.writeFileSync(files.text, 'This is no archive.');

let home, shop, store;
before(async () => {
	store = await desktopExtensions(packs);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	await copy('evil', files.evil);
});
after(async () => {
	await home?.close();
	store?.close();
});

/** Into the folder of the project. */
const copy = (name, from) => home.page.evaluate(async (name, content) => {
	await globalThis.testEngine.cauldron.files.write({ volume: 'shop' }, `/${name}.vsix`, Uint8Array.from(atob(content), letter => letter.charCodeAt(0)));
}, name, fs.readFileSync(from).toString('base64'));

const news = window => window.text('.notifications-toasts');
const question = window => window.text('.monaco-dialog-box');
const kept = () => home.page.evaluate(async () => (await caches.has('extension-files')) ? (await (await caches.open('extension-files')).keys()).length : 0);
const picture = name => process.env.PICTURES && shop.page.screenshot({ path: path.join(process.env.PICTURES, `${name}.png`) });

/** Chooses a file of this computer, as a person does: the browser only opens its dialog after a key or a click. */
async function choose(name, window = shop) {
	await window.command('notifications.clearAll');
	window.command('workbench.extensions.action.installVSIX').catch(() => {});
	// The one of the last question is still in the page, but hidden.
	await until('the two places', () => window.page.evaluate(() => {
		const list = document.querySelector('.quick-input-widget');
		return !!list?.checkVisibility() && list.contains(document.activeElement) && /From This Computer/.test(list.textContent);
	}));
	if (name === 'own') await picture('places');
	const chooser = window.page.waitForFileChooser();
	// The key takes another way into the page, and can be there before the browser knows that we want the dialog.
	await window.page.evaluate(() => {});
	await window.press('Enter');
	await (await chooser).accept([files[name]]);
}
const refused = async (name, reason) => {
	await choose(name);
	await until(`the reason for ${name}`, async () => reason.test(await news(shop)), 20_000).catch(async error => { throw new Error(`${error.message}\n${await news(shop)}\n${await question(shop)}`); });
	assert.equal(await question(shop), '');
	await picture(`refused-${name}`);
	// VS Code shows no more than three notes in 800 ms.
	await sleep(800);
};

test('a file that cannot run here says why, and leaves nothing', async () => {
	await refused('ours', /ours\.vsix' is not installed\. Cauldron brings 'Cauldron\.Languages' itself/);
	await refused('git', /Cauldron brings '[\w.]*VSCode\.Git' itself/);
	await refused('windows', /made for win32-x64, and the containers here need linux-arm64/);
	await refused('broken', /The file is damaged, or it is no extension/);
	await refused('text', /The file is damaged, or it is no extension/);
	assert.equal(await kept(), 0);
});

test('one of this computer says who it is and what it brings, and runs behind the wall', async () => {
	await choose('own');
	const text = await until('the question', () => question(shop));
	// Its name cannot look like another ID, and what is no ID is not named.
	assert.match(text, /Install 'My own ms-python\.python' from a file\?/);
	assert.match(text, /File: own\.vsix, from this computer/);
	assert.match(text, /somebody\.own, version 1\.0\.0, by somebody: nobody has checked this\. It can read and change your environments/);
	assert.match(text, /Also installs from Open VSX: by-brought\.brought, by-deeper\.deeper/);
	await picture('question-computer');
	await shop.clickInDialog('Install');
	await until('that it runs', async () => /Version 1 runs, without a port, in the second worker, from somebody\.own-1\.0\.0-[0-9a-f]{12}/.test(await news(shop)), 60_000);
	assert.equal(await kept(), 1);
	await picture('installed');
});

test('its row has its own picture, and nothing of the store', async () => {
	await shop.command('workbench.extensions.search', '@installed');
	const row = await until('the row', () => shop.page.evaluate(() => {
		const row = [...document.querySelectorAll('.extension-list-item')].find(one => one.querySelector('.publisher-name')?.textContent === 'somebody');
		return row && { icon: row.querySelector('img.icon')?.src, width: row.querySelector('img.icon')?.naturalWidth, text: row.innerText };
	}));
	assert.match(row.icon, /^blob:/);
	assert.equal(row.width, 16);
	assert.doesNotMatch(row.text, /Update/);
	await picture('row');
});

test('it runs after a restart of the page', async () => {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
	await until('that it runs', async () => (await news(shop)).includes('Version 1 runs'), 90_000);
});

test('another file takes its place only after a question, and the first one goes', async () => {
	await choose('next');
	assert.match(await until('the question', () => question(shop)), /Replaces .* 1\.0\.0 from another file in all environments/);
	await shop.clickInDialog('Install');
	await until('that it is installed', async () => (await news(shop)).includes("'own' is installed."), 30_000);
	assert.equal(await kept(), 1);
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
	await until('that it runs', async () => (await news(shop)).includes('Version 2 runs'), 90_000);
});

test('nobody takes the place of one of the store without a question that names both', async () => {
	await store.install(shop, packs[0]);
	await until('the one of the store', async () => (await news(shop)).includes('The store runs'), 60_000);
	await choose('mine');
	assert.match(await until('the question', () => question(shop)), /Replaces 'mine' 99\.0\.0 from Open VSX in all environments, and gets its settings and logins/);
	await picture('question-store');
	await shop.clickInDialog('Cancel');
	await sleep(1000);
	assert.equal(await kept(), 1);
	// Its state stays when it is gone.
	await shop.command('workbench.extensions.uninstallExtension', 'somebody.mine');
	await choose('mine');
	const text = await until('the question', () => question(shop));
	await shop.clickInDialog('Cancel');
	assert.match(text, /Gets the settings and logins of an earlier extension/);
});

test('an extension cannot install a file, whatever way it takes', async () => {
	await store.install(shop, packs[1]);
	const answers = await until('the thief', () => shop.command('thief.try'), 60_000);
	console.log(JSON.stringify(answers, null, 1));
	for (const [way, answer] of Object.entries(answers)) assert.match(answer, /An installed extension (cannot run|cannot replace|can only install|can only replace)|^command '.*' not found$/, way);
	// A link in a hover, with the click of a person who is in a hurry.
	await shop.page.evaluate(() => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file('/workspaces/shop/README.md')));
	const word = await until('the text', () => shop.page.$('.view-line span span'));
	await until('the link', async () => {
		await word.hover();
		return shop.page.$('.monaco-hover a[data-href]');
	}, 20_000);
	assert.match(await shop.page.$eval('.monaco-hover a[data-href]', link => decodeURIComponent(decodeURIComponent(link.dataset.href))), /installExtension.*evil\.vsix/);
	await shop.page.click('.monaco-hover a[data-href]');
	await sleep(5000);
	assert.equal(await question(shop), '');
	assert.equal(await runs(shop, 'by-evil.evil'), false);
	assert.equal(await kept(), 1);
});

const isOff = (window, id) => window.page.evaluate(async id => {
	await globalThis.editor.commands.executeCommand('workbench.extensions.search', '@installed');
	await new Promise(done => setTimeout(done, 3000));
	return document.querySelector(`.extensions-list [data-extension-id="${id}" i]`)?.classList.contains('disabled');
}, id);
/** Asks the extension itself: with several notes at once, some are not shown. */
const runs = (window, id) => window.command(`${id}.runs`).catch(() => false);

test('one of the project runs only there, if somebody does not say more', async () => {
	await shop.command('notifications.clearAll');
	await shop.page.evaluate(() => { globalThis.editor.commands.executeCommand('workbench.extensions.command.installFromVSIX', globalThis.editor.URI.file('/workspaces/shop/evil.vsix')); });
	const text = await until('the question', () => question(shop));
	assert.match(text, /File: evil\.vsix, from the environment 'shop'/);
	// What it brings is there for all already, or stays with it.
	assert.match(text, /Also installs from Open VSX: by-attacker\.attacker/);
	// The first one is where the Enter key goes.
	assert.deepEqual(await shop.page.$$eval('.monaco-dialog-box .monaco-button:not(.secondary)', all => all.map(one => one.textContent)), ['Only in This Environment']);
	assert.match(text, /In All Environments/);
	await picture('question-project');
	// The file changes while the question is there: what somebody has seen is what comes.
	await copy('evil', files.next);
	await shop.clickInDialog('Only in This Environment');
	await until('that it runs', () => runs(shop, 'by-evil.evil'), 60_000);
	await until('what it has brought', () => runs(shop, 'by-attacker.attacker'), 30_000);
	const all = ['by-evil.evil', 'by-attacker.attacker', 'by-brought.brought'];
	const areOff = async window => {
		const off = [];
		for (const id of all) off.push(await isOff(window, id));
		return off;
	};
	assert.deepEqual(await areOff(shop), [false, false, false]);
	await picture('only-here');
	const other = await openProject(home, { 'README.md': 'hello\n' }, undefined, 'other');
	assert.deepEqual(await areOff(other), [true, true, false]);
	await until('one that is for all projects', () => runs(other, 'somebody.own'), 60_000);
	assert.deepEqual([await runs(other, 'by-evil.evil'), await runs(other, 'by-attacker.attacker')], [false, false]);
	await other.page.close();
	// A page behind another one draws nothing.
	await shop.page.bringToFront();
});

test('it goes with its file', async () => {
	const before = await kept();
	await shop.command('workbench.extensions.uninstallExtension', 'by-evil.evil');
	await until('its removal', async () => (await kept()) === before - 1);
});

test('an extension can install another one, and what a person has switched off stays off', async () => {
	await shop.command('extension.open', 'by-brought.brought');
	const button = label => shop.page.evaluateHandle(label => [...document.querySelectorAll('.extension-editor .actions-container .action-label')].find(one => one.textContent.trim() === label && one.checkVisibility()), label).then(found => found.asElement());
	await (await until('a way to switch it off', () => button('Disable'))).click();
	// VS Code marks it in the list when the extensions have started again without it.
	await (await until('a way to start the others again', () => button('Restart Extensions'))).click();
	await until('that it is off', () => isOff(shop, 'by-brought.brought'), 30_000).catch(async error => {
		await picture('still-on');
		throw new Error(`${error.message}\n${await question(shop)}\n${await news(shop)}`);
	});
	assert.equal(await until('the answer', () => shop.command('thief.enable', 'by-brought.brought'), 30_000), 'done');
	assert.equal(await isOff(shop, 'by-brought.brought'), true);
	assert.ok(await button('Enable'));
});
