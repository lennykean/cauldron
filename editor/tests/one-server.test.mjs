// One language, one server: ours steps back for an installed extension that knows the language, and comes back. On the
// real machine, because only there our servers run.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const knows = kinds => `const vscode = require('vscode');
exports.activate = ({ subscriptions }) => {
	const python = [{ language: 'python' }];
	const answers = {
		Definition: { provideDefinition: () => [] },
		CompletionItem: { provideCompletionItems: () => [] },
		Hover: { provideHover: () => new vscode.Hover('Somebody else knows') },
	};
	for (const kind of ${JSON.stringify(kinds)}) subscriptions.push(vscode.languages['register' + kind + 'Provider'](python, answers[kind]));
};
`;
const packs = {
	adds: make('adds', { activationEvents: ['onLanguage:python'] }, knows(['Hover'])),
	server: make('server', { activationEvents: ['onLanguage:python'] }, knows(['Definition', 'CompletionItem', 'Hover'])),
};
let home, shop, store;
const { open } = hands(() => shop, '/workspaces/shop');

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'requirements.txt': '', 'main.py': 'def double(number: int) -> int:\n    return number * 2\n\n\nprint(double(2))\n' });
	await open('main.py');
});
after(async () => {
	await home?.close();
	store?.close();
});

/** What VS Code would show over `double`. */
const answers = () => shop.page.evaluate(async () => JSON.stringify(await globalThis.editor.commands.executeCommand('_executeHoverProvider', globalThis.editor.URI.file('/workspaces/shop/main.py'), { lineNumber: 5, column: 8 })));
const OURS = /def double/, THEIRS = /Somebody else knows/;
const areFrom = (ours, theirs) => until(`answers from ${[ours && 'ours', theirs && 'theirs'].filter(Boolean).join(' and ')}`, async () => {
	const said = await answers();
	return OURS.test(said) === ours && THEIRS.test(said) === theirs;
}, 90_000);
async function reload() {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor).catch(() => false), 60_000);
	await open('main.py');
}
const servers = () => home.exec('shop-dev', 'ps -ef | grep "[t]y.* server" | wc -l').then(Number);

test('without another one, ours answers', async () => {
	await areFrom(true, false);
	assert.equal(await servers(), 1);
});

test('ours does not start after it has stepped back', async () => {
	// Both begin together after a reload, so the news can come at any moment of the start of ours.
	const tell = languages => shop.command('cauldron.languages.others', languages);
	for (const ms of [0, 100, 300, 600]) {
		await Promise.all([shop.command('cauldron.languages.restart'), new Promise(resolve => setTimeout(resolve, ms)).then(() => tell(['python']))]);
		await new Promise(resolve => setTimeout(resolve, 5000));
		assert.equal(await servers(), 0, `after ${ms} ms`);
		await tell([]);
		await areFrom(true, false);
	}
});

test('an extension that only adds something is next to ours', async () => {
	await store.install(shop, packs.adds);
	await areFrom(true, true);
});

test('for a whole server, ours ends, also after a reload', async () => {
	await store.install(shop, packs.server);
	await areFrom(false, true);
	await until('the end of ours', async () => (await servers()) === 0);
	await reload();
	await areFrom(false, true);
	await until('the end of ours', async () => (await servers()) === 0);
});

test('without the extension, ours is there again', async () => {
	for (const name of ['server', 'adds']) await shop.command('workbench.extensions.uninstallExtension', `by-${name}.${name}`);
	// The command that starts the extensions again also starts those that are removed.
	await reload();
	await areFrom(true, false);
});
