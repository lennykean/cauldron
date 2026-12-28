// VS Code with the demo container as a normal web page: what page.test.mjs cannot show while the containers of
// the engine have no files.
import { after, before, test } from 'node:test';
import { openEditor, until } from './harness.mjs';

let editor;
before(async () => { editor = await openEditor({ asWebPage: true }); });
after(() => editor?.close());

test('TypeScript follows imports into other files', async () => {
	await editor.open('src/index.ts');
	await until('the hover text', async () => JSON.stringify(await editor.commandOn('_executeHoverProvider', 'src/index.ts', { lineNumber: 3, column: 24 })).includes('Adds two numbers'), 30000);
});

test('the Markdown preview shows a picture from the container', async () => {
	await editor.open('README.md');
	await until('the file', async () => (await editor.text('.view-lines')).includes('Demo'));
	await editor.start('markdown.showPreview');
	await until('the picture', async () => {
		for (const frame of editor.page.frames()) {
			if (frame.url().includes('sandboxed.html') && await frame.evaluate(() => document.querySelector('img')?.naturalWidth === 96).catch(() => false)) return true;
		}
	}, 30000);
});
