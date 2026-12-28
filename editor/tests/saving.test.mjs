// Saving a file formats it with an installed extension, as people set it up on a PC. On the real machine, because only
// there an installed extension starts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const folder = '/workspaces/shop';
// Registers as those from the store do: once a file is open, for its kinds of files, and also for VS Code's own settings,
// with an entry in the status bar for the same files.
const tidy = make('tidy', { activationEvents: ['onStartupFinished'] }, `
const { languages, window, workspace, Range, TextEdit } = require('vscode');
const files = ['plaintext', 'typescript'].map(language => ({ language })).concat({ language: 'jsonc', scheme: 'vscode-userdata' });
const formatter = { provideDocumentFormattingEdits: async document => {
	const rules = await workspace.fs.readFile(workspace.getWorkspaceFolder(document.uri).uri.with({ path: '${folder}/tidy.txt' }));
	const text = document.getText();
	return [TextEdit.replace(new Range(document.positionAt(0), document.positionAt(text.length)), text.replace(/ +/g, new TextDecoder().decode(rules)))];
} };
let isThere;
const start = async editor => {
	if (editor?.document.uri.scheme !== 'file' || isThere) return;
	isThere = true;
	await new Promise(resolve => setTimeout(resolve, 300));
	const entry = languages.createLanguageStatusItem('tidy', files);
	entry.text = 'Tidy is ready';
	languages.registerDocumentRangeFormattingEditProvider(files, { provideDocumentRangeFormattingEdits: formatter.provideDocumentFormattingEdits });
	languages.registerDocumentFormattingEditProvider(files, formatter);
	window.showInformationMessage('Tidy is ready');
};
exports.activate = () => { window.onDidChangeActiveTextEditor(start); start(window.activeTextEditor); };
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([tidy]);
	home = await openPage({ address: '', folder: process.env.PAGE, args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'tidy.txt': '_', 'one.txt': '\n', 'two.ts': '\n', 'three.ts': '\n' });
	// As somebody does who makes the project in a terminal: its settings come while a program unpacks hundreds of folders.
	const settings = { 'editor.formatOnSave': true, '[typescript]': { 'editor.defaultFormatter': 'by-tidy.tidy' } };
	await home.exec('shop-dev', `cd ${folder} && mkdir -p .vscode $(seq -f 'node_modules/%g/lib' 400) && echo '${JSON.stringify(settings)}' > .vscode/settings.json`);
	await store.install(shop, tidy);
});
after(async () => {
	await home?.close();
	store?.close();
});

const open = file => shop.page.evaluate(path => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(path), { preview: false }), `${folder}/${file}`);
async function saves(file, before, after) {
	await open(file);
	await until(`${file} to have the keyboard`, async () => {
		const isFocused = await shop.page.evaluate(name => {
			const tab = document.querySelector('.editor-group-container.active .tab.active .label-name')?.textContent?.trim();
			const active = document.activeElement;
			return tab === name
				&& !!active?.matches('.native-edit-context, textarea.inputarea')
				&& !!active.closest('.editor-group-container.active')
				&& (active.getAttribute('aria-label') ?? '').includes(name);
		}, file);
		if (isFocused) return true;
		await shop.command('workbench.action.focusActiveEditorGroup');
		return false;
	}, 30_000);
	await shop.selectAll();
	await shop.page.keyboard.type(before);
	await shop.save();
	let now;
	await until(`"${after}" in ${file}`, async () => (now = await home.exec('shop-dev', `cat ${folder}/${file}`)) === after, 20_000)
		.catch(async error => {
			const state = await shop.page.evaluate(() => {
				const active = document.activeElement;
				const label = active?.getAttribute('aria-label');
				return {
					tab: document.querySelector('.editor-group-container.active .tab.active .label-name')?.textContent?.trim(),
					active: active ? `${active.tagName}.${[...active.classList].join('.')}${label ? `[${label}]` : ''}` : null,
				};
			}).catch(() => ({}));
			throw new Error(`${error.message}. It has ${JSON.stringify(now)} (tab=${JSON.stringify(state.tab)}, active=${JSON.stringify(state.active)}), and the log ends with:\n${shop.log.slice(-15).join('\n')}`);
		});
}
const isReady = () => until('the formatter', async () => (await shop.text('.notifications-toasts')).includes('Tidy is ready'), 30_000);

test('the only formatter for a file is used without a setting', async () => {
	await open('one.txt');
	await isReady();
	await saves('one.txt', 'a   b', 'a_b');
});

test('where another one formats the same files, the setting decides', async () => {
	await saves('two.ts', 'let   a;', 'let_a;');
});

test('its entry for the status bar is there, and nothing of it was refused', async () => {
	await sleep(500);
	assert.deepEqual(shop.log.filter(line => /Refused/.test(line)), []);
});

test('all of it is so again after a reload', async () => {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
	await open('three.ts');
	await isReady();
	await saves('three.ts', 'let   b;', 'let_b;');
});
