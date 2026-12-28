// Checks the parts of VS Code that an extension page is most likely to break. Needs no network.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openEditor, sleep, until } from './harness.mjs';

/** @type {Awaited<ReturnType<typeof openEditor>>} */
let editor;
before(async () => { editor = await openEditor(); });
after(() => editor?.close());

const lines = '.editor-group-container.active .editor-instance .view-lines';
const quickInput = '.quick-input-list .monaco-list-row';

const sandboxed = async (wanted = '') => {
	for (const frame of editor.page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
		const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
		if (text && text.includes(wanted)) return frame;
	}
};

test('VS Code extensions run in a page without access to Chrome or to stored data', async () => {
	assert.deepEqual(await editor.command('demo-container.report'), {
		origin: 'null',
		crossOriginIsolated: true,
		sharedMemory: 'function',
		chromeApis: 'none',
		storage: 'blocked: SecurityError',
		files: 'blocked: TypeError',
		port: { type: 'pong', from: editor.origin }, // the one way out
	});
});

test('settings apply at once', async () => {
	await editor.command('workbench.action.openSettingsJson');
	await until('settings.json', async () => (await editor.text('.monaco-modal-editor-block')).includes('settings.json'));
	await editor.selectAll();
	// Auto-close adds the last bracket. The last two settings stop the only requests that VS Code makes by itself.
	await editor.page.keyboard.type('{ "editor.fontSize": 22, "terminal.integrated.gpuAcceleration": "off", "typescript.tsserver.web.typeAcquisition.enabled": false, "json.schemaDownload.enable": false', { delay: 5 });
	await editor.save();
	await until('the bigger font', () => editor.page.$eval('.monaco-modal-editor-block .view-lines', e => getComputedStyle(e).fontSize === '22px'));

	await editor.command('workbench.action.openSettings', 'editor.fontSize');
	await until('the settings page', async () => (await editor.text('.settings-editor .setting-item-label')).includes('Font Size'));
	assert.equal(await editor.page.$eval('.settings-editor .setting-item-control input', e => e.value), '22');
	await editor.command('workbench.action.closeModalEditor');
});

test('themes load from packed files', async () => {
	const background = () => editor.page.$eval('.monaco-workbench', e => getComputedStyle(e).backgroundColor);
	const light = await background();
	await editor.start('workbench.action.selectTheme');
	await until('the list of themes', async () => (await editor.text(quickInput)).includes('Light'));
	await editor.page.keyboard.type('Dark Modern');
	await until('the theme', async () => (await editor.text(`${quickInput}.focused`)).includes('Dark Modern'));
	await editor.page.keyboard.press('Enter');
	await until('the dark background', async () => (await background()) !== light && editor.page.$('.monaco-workbench.vs-dark'));
});

test('the terminal shows output', async () => {
	await editor.command('workbench.action.terminal.new');
	await until('the terminal to have the keyboard', () => editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')));
	await editor.page.keyboard.type('cat src/math.ts\r');
	const shown = () => editor.text('.xterm-rows');
	await until('the output', async () => (await shown()).includes('return a + b;')).catch(async error => assert.fail(`${error.message}. The terminal shows: ${await shown()}`));
	await editor.command('workbench.action.terminal.killAll');
});

test('the terminal still works when extension manifests load slowly', async () => {
	const slow = await openEditor({
		asWebPage: true,
		prepare: async page => {
			const cdp = await page.createCDPSession();
			await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*demo-container/package.json*' }] });
			cdp.on('Fetch.requestPaused', async ({ requestId }) => {
				await sleep(500);
				await cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
			});
		},
	});
	try {
		await slow.command('workbench.action.terminal.new');
		await until('the terminal to have the keyboard', () => slow.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')));
		await slow.page.keyboard.type('cat src/math.ts\r');
		const shown = () => slow.text('.xterm-rows');
		await until('the output', async () => (await shown()).includes('return a + b;')).catch(async error => assert.fail(`${error.message}. The terminal shows: ${await shown()}`));
	} finally {
		await slow.close();
	}
});

test('search finds text and files', async () => {
	await editor.command('workbench.action.findInFiles', { query: 'adds two', triggerSearch: true });
	await until('one result', async () => /1 result in 1 file/.test(await editor.text('.search-view .message')));
	await editor.start('workbench.action.quickOpen', 'site');
	await until('site.css', async () => (await editor.text(quickInput)).includes('site.css'));
	await editor.page.keyboard.press('Escape');
});

test('TypeScript checks types and follows imports into other files', async () => {
	await editor.open('src/index.ts', { preview: false });
	await until('the file', async () => (await editor.text(lines)).includes('const total'));
	await until('exactly one error', async () => (await editor.page.$$('.editor-instance .squiggly-error')).length === 1, 30000);
	const hover = JSON.stringify(await editor.commandOn('_executeHoverProvider', 'src/index.ts', { lineNumber: 3, column: 24 }));
	assert.match(hover, /Adds two numbers/); // the comment is in math.ts
});

test('CSS, HTML and JSON have their language features', async () => {
	await editor.open('styles/site.css', { preview: false });
	await until('the colour swatch', () => editor.page.$('.editor-instance .colorpicker-color-decoration'), 20000);
	await editor.open('package.json', { preview: false });
	await until('the outline of the JSON file', async () => JSON.stringify(await editor.commandOn('_executeDocumentSymbolProvider', 'package.json')).includes('scripts'));
	await editor.open('index.html', { preview: false });
	await until('the outline of the HTML file', async () => JSON.stringify(await editor.commandOn('_executeDocumentSymbolProvider', 'index.html')).includes('h1'));
});

test('Markdown preview runs scripts, loads a picture from the container and follows edits', async () => {
	await editor.open('README.md', { preview: false });
	await until('the file', async () => (await editor.text(lines)).includes('# Demo container'));
	await editor.command('markdown.showPreviewToSide');
	const frame = await until('the preview', () => sandboxed('These files live in memory'), 20000);
	assert.equal(await frame.evaluate(() => window.origin), 'null');
	assert.ok(await until('the picture', () => frame.evaluate(() => document.querySelector('img')?.naturalWidth === 96)));
	assert.match(await frame.evaluate(() => getComputedStyle(document.querySelector('.hljs-keyword') ?? document.body).color), /^rgb/);

	await editor.command('workbench.action.focusFirstEditorGroup');
	await editor.page.click(lines);
	await editor.goToEnd();
	await editor.page.keyboard.type('typed while the preview is open');
	await until('the new text in the preview', () => sandboxed('typed while the preview is open'));
});

test('keys pressed inside a webview reach the workbench', async () => {
	const element = await editor.page.$('iframe.webview');
	await element.click();
	await until('the webview to have the focus', () => editor.page.evaluate(() => document.activeElement?.matches('iframe.webview')));
	await sleep(300);
	await editor.page.keyboard.press('F1');
	await until('the command palette', async () => (await editor.page.$eval('.quick-input-widget', e => e.style.display)) !== 'none');
	await editor.page.keyboard.press('Escape');
});

test('a webview that briefly gets focus does not steal the keyboard back from a terminal', async () => {
	await editor.command('workbench.action.terminal.new');
	await until('the terminal to have the keyboard', async () => {
		await editor.command('workbench.action.terminal.focus');
		return editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
	});
	await editor.page.evaluate(() => {
		document.querySelector('iframe.webview').contentWindow.focus();
		document.querySelector('.xterm-helper-textarea').focus();
	});
	await sleep(100);
	assert.equal(await editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), true, 'the webview stole the keyboard back from the terminal');
	await editor.page.keyboard.type('echo still-here\r');
	await until('the output', async () => (await editor.text('.xterm-rows')).includes('still-here'));
	// When the webview keeps focus, its host still passes the keyboard on to the sandboxed content.
	const frame = await sandboxed('These files live in memory');
	await editor.page.evaluate(() => document.querySelector('iframe.webview').contentWindow.focus());
	await until('the sandboxed content to have the focus', () => frame.evaluate(() => document.hasFocus()));
	await editor.command('workbench.action.terminal.killAll');
});

test('settings and the storage of VS Code extensions survive a reload', async () => {
	await editor.command('demo-container.note', 'remember me');
	await sleep(1000); // VS Code writes it a moment later
	await editor.reload();
	assert.equal(await editor.command('demo-container.note'), 'remember me');
	assert.ok(await editor.page.$('.monaco-workbench.vs-dark'));
	await editor.open('index.html');
	await until('the bigger font', () => editor.page.$eval(lines, e => getComputedStyle(e).fontSize === '22px'));
});

test('none of this needed the network', () => {
	// memfs+.vscode-resource.vscode-cdn.net is a made-up name. Chrome refuses to look it up because of the plus sign.
	const others = [...new Set(editor.requests.map(url => new URL(url).host))].filter(host => !/^\w+\+\w*\.vscode-resource\.vscode-cdn\.net$/.test(host));
	assert.deepEqual(others, []);
});
