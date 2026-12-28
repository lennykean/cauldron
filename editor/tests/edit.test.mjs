// Opens the editor in a headless Chrome and edits a file, only with the mouse and keyboard.
//   npm test
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openEditor, until } from './harness.mjs';

/** @type {Awaited<ReturnType<typeof openEditor>>} */
let editor;
before(async () => { editor = await openEditor(); });
after(() => editor?.close());

const explorer = '.explorer-folders-view .monaco-list-row';
const lines = '.editor-group-container.active .editor-instance .view-lines';

async function clickInExplorer(name) {
	const row = await until(`${name} in the explorer`, async () => {
		for (const r of await editor.page.$$(explorer)) {
			if ((await r.evaluate(e => e.textContent)).trim() === name) return r;
		}
	});
	await row.click({ count: 2 });
}

test('the explorer shows the files of the demo container', async () => {
	await until('the files', async () => (await editor.text(explorer)).includes('README.md'), 30000);
	assert.match(await editor.text(explorer), /package\.json/);
});

test('a file opens, takes text and is saved', async () => {
	await clickInExplorer('package.json');
	await until('the text of the file', async () => (await editor.text(lines)).includes('"name": "demo"'));

	await editor.page.click(lines);
	await editor.goToEnd();
	await editor.page.keyboard.type('// written by the test');
	// VS Code draws it a moment after the last key.
	await until('the new text', async () => (await editor.text(lines)).includes('// written by the test'));
	await editor.save();
});

test('the saved text reached the container', async () => {
	// A second look through another door: the fake shell reads the same files.
	await editor.command('workbench.action.terminal.new');
	await until('the terminal', () => editor.page.$('.terminal-wrapper.active .xterm-helper-textarea'));
	await until('the terminal to have the keyboard', () => editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')));
	await editor.page.keyboard.type('cat package.json > copy.txt\r');

	await clickInExplorer('copy.txt').catch(async error => assert.fail(`${error.message}. The terminal shows: ${await editor.text('.xterm-rows')}`));
	await until('the copy', async () => (await editor.text(lines)).includes('// written by the test'));
});

test('the editor itself needs no network', () => {
	// VS Code fetches descriptions of well-known JSON files. The setting json.schemaDownload.enable turns that off.
	const others = [...new Set(editor.requests.map(url => new URL(url).host))].filter(host => !/^(www|json)\.schemastore\.org$/.test(host));
	assert.deepEqual(others, []);
});
