// An installed extension runs in a host of its own, which starts when somebody installs the first one. What the others have
// found until then, it has to know as well.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const pack = make('late', { activationEvents: ['onStartupFinished'], contributes: { commands: [{ command: 'late.problems', title: 'Problems' }] } }, `const vscode = require('vscode');
exports.activate = ({ subscriptions }) => subscriptions.push(vscode.commands.registerCommand('late.problems', () =>
	vscode.languages.getDiagnostics().flatMap(([uri, found]) => found.map(({ message }) => uri.path + ': ' + message))));
`);
const PROBLEM = "/workspaces/shop/wrong.ts: Type 'string' is not assignable to type 'number'.";
let home, shop, store;

const open = () => shop.page.evaluate(() => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file('/workspaces/shop/wrong.ts')));

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'wrong.ts': "export const a: number = 'text';\n" });
	await open();
	await until('the problem', async () => (await shop.page.$$('.squiggly-error')).length, 90_000);
});
after(async () => {
	await home?.close();
	store?.close();
});

const heard = () => until('its command', () => shop.page.evaluate(() => globalThis.editor.commands.executeCommand('late.problems')).catch(() => {}), 60_000);

test('it knows the problems that were there before it', async () => {
	await store.install(shop, pack);
	assert.deepEqual(await heard(), [PROBLEM]);
});

test('it knows them after a reload', async () => {
	await shop.page.reload();
	// Before that, the window does not reach the files, and nobody could click on one.
	await until('the file', async () => (await shop.text('.explorer-folders-view')).includes('wrong.ts'), 60_000);
	await open();
	await until('the problem', async () => (await heard()).includes(PROBLEM), 90_000);
});
