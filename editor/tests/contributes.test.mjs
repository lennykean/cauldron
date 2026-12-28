// Installed extensions that only name something in their manifest which one of VS Code's own reads, and never ask for it in
// their code. On the real machine, because only there they start.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const FOLDER = '/workspaces/shop';
const atOnce = { activationEvents: ['*'] };
const packs = {
	// A plugin for TypeScript that finds one more error in each file.
	checks: make('checks', { ...atOnce, contributes: { typescriptServerPlugins: [{ name: 'checks-plugin', enableForWorkspaceTypeScriptVersions: true }] }, modules: { 'checks-plugin': `
		module.exports = () => ({ create({ languageService }) {
			const more = Object.create(null);
			for (const key of Object.keys(languageService)) more[key] = (...args) => languageService[key](...args);
			more.getSemanticDiagnostics = name => [...languageService.getSemanticDiagnostics(name), { file: languageService.getProgram().getSourceFile(name), start: 0, length: 6, category: 1, code: 9001, messageText: 'The plugin was here' }];
			return more;
		} });` } }),
	colors: make('colors', { ...atOnce, contributes: { css: { customData: ['./media/colors.json'] } }, files: { 'colors.json': '{ "version": 1.1, "properties": [{ "name": "plum-color" }] }' } }),
	// A style and a script for the Markdown preview.
	pages: make('pages', { ...atOnce, contributes: { 'markdown.previewStyles': ['./media/plum.css'], 'markdown.previewScripts': ['./media/plum.js'] }, files: { 'plum.css': 'h1 { text-indent: 7px; }', 'plum.js': "document.body.dataset.plum = 'here';" } }),
	// VS Code's own one for HTML also sees what is in the other worker, so nobody has to decide anything.
	marks: make('marks', { ...atOnce, contributes: { html: { customData: ['./media/marks.json'] } }, files: { 'marks.json': '{ "version": 1.1, "tags": [{ "name": "plum-mark" }] }' } }, "exports.activate = () => { require('vscode').window.showInformationMessage('Marks runs'); };"),
};
let home, shop, store;

const said = () => shop.text('.notifications-toasts');
const says = (text, ms = 60_000) => until(text, async () => (await said()).includes(text), ms);
const press = label => shop.page.evaluate(label => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === label).click(), label);

/** What the preview shows, from the text of the file and from the extension. */
async function previewed() {
	await hands(() => shop, FOLDER).open('notes.md');
	// Pass the file URI as VS Code's Open Preview button does so a reload that already activated
	// markdown-language-features does not hit activeTextEditor === undefined before the host catches up.
	await shop.page.evaluate(path => { globalThis.editor.commands.executeCommand('markdown.showPreview', globalThis.editor.URI.file(path)); }, `${FOLDER}/notes.md`);
	const look = () => {
		const title = document.querySelector('h1');
		return title && [title.textContent.trim(), getComputedStyle(title).textIndent, document.body.dataset.plum].join(' ');
	};
	await until('the preview with the style and the script', async () => (await Promise.all(shop.page.frames().map(frame => frame.evaluate(look).catch(() => '')))).includes('Plums 7px here'), 60_000);
}

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, {
		'.cauldron': 'dev:\n  image: node:24-alpine\n',
		'notes.md': '# Plums\n',
		'notes.ipynb': JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: 'markdown', id: 'one', metadata: {}, source: ['# Pears\n'] }] }),
		'right.ts': 'export const count = 1;\n',
		'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
	});
});
after(async () => {
	await home?.close();
	store?.close();
});

test('one that VS Code sees from the other worker asks nothing', async () => {
	await store.install(shop, packs.marks);
	await says('Marks runs');
	await shop.command('notifications.clearAll');
});

test('one that names a plugin for TypeScript asks, and after the answer the plugin works', async () => {
	await store.install(shop, packs.checks);
	await store.install(shop, packs.colors);
	await store.install(shop, packs.pages);
	await says("'checks', 'colors', 'pages' can work together with ");
	const question = await said();
	assert.match(question, /'JavaScript and TypeScript Language Features'/);
	assert.match(question, /'CSS Language Features'/);
	assert.match(question, /'Markdown Language Features'/);
	assert.doesNotMatch(question, /marks|HTML/);
	await press('Restart Extensions');
	await says('Marks runs');
	await hands(() => shop, FOLDER).open('right.ts');
	await shop.start('workbench.actions.view.problems');
	await until('the error of the plugin', async () => (await shop.text('.markers-panel .monaco-list-row')).includes('The plugin was here'), 90_000);
	assert.doesNotMatch(await said(), /can work together/);
});

test('the preview of Markdown has the style and the script of an extension', previewed);

test('what draws text in notebooks is there, too', async () => {
	await shop.page.evaluate(path => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(path)), `${FOLDER}/notes.ipynb`);
	await shop.clickInDialog('Open Notebook'); // it asks whether to trust the file
	const look = () => [...document.querySelectorAll('.preview')].some(cell => cell.shadowRoot?.querySelector('h1')?.textContent.includes('Pears'));
	await until('the title of the notebook', async () => (await Promise.all(shop.page.frames().map(frame => frame.evaluate(look).catch(() => false)))).includes(true), 60_000);
});

test('after a reload the plugin works without a question', async () => {
	await shop.reload();
	// The other files took its place.
	await hands(() => shop, FOLDER).open('right.ts');
	await until('the error of the plugin', async () => { await shop.start('workbench.actions.view.problems'); return (await shop.text('.markers-panel .monaco-list-row')).includes('The plugin was here'); }, 120_000);
	assert.doesNotMatch(await said(), /can work together/);
	await previewed();
});
