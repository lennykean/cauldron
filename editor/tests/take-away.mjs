// Shows that every change to VS Code is needed: takes one away at a time and looks at what breaks.
//   npm run test:changes              all of them, about two minutes
//   node tests/take-away.mjs 04       only the ones with "04" in the name
// It works on the full build, not the quick one, and needs the network for the icons from Open VSX.
// Exit code 1 means that something else broke than expected.
import fs from 'node:fs';
import path from 'node:path';
import { linkFolder } from '../scripts/files.mjs';
import { testExtensionDir, vscodeVersion, workDir } from '../scripts/paths.mjs';
import { run } from '../scripts/tools.mjs';
import { openEditor, sleep, until } from './harness.mjs';

const code = 'editor/vscode/out/';
const workbench = 'editor/vscode/out/vs/code/browser/chromeExtension/workbench.js';
const extensionHost = 'editor/vscode/out/vs/workbench/api/worker/extensionHostWorkerMain.js';
const hostPage = 'editor/vscode/out/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html';
const webviewPage = 'vs/workbench/contrib/webview/browser/pre/index.html';

// VS Code's own versions of two pages
const originals = fs.mkdtempSync(path.join(workDir, 'tmp-originals-'));
const inArchive = file => `vscode-${vscodeVersion}/src/${file}`;
await run('tar', ['-xzf', path.join('..', `vscode-${vscodeVersion}.tar.gz`), inArchive(hostPage.slice(code.length)), inArchive(webviewPage)], { cwd: originals });
const original = file => () => fs.readFileSync(path.join(originals, inArchive(file)), 'utf8');

const swap = (from, to) => text => {
	const changed = text.replaceAll(from, to);
	if (changed === text) throw new Error(`Nothing to take away: ${from}`);
	return changed;
};
/** Renames the method that starts workers, so that VS Code's own version is used again. */
const withoutWorkerStart = text => {
	const file = text.indexOf('chromeExtension/workerMain.js');
	const method = text.lastIndexOf('_createWorker(', file);
	if (file < 0 || method < 0 || file - method > 400) throw new Error('Nothing to take away: worker start');
	return `${text.slice(0, method)}_unused(${text.slice(method + '_createWorker('.length)}`;
};
const noExtensions = ['files']; // without VS Code extensions there are no files, so nothing else can be checked

const changes = [
	{ name: 'nothing', breaks: [], edit: {} },
	{ name: 'added file: workers start from a packed file', breaks: ['comparing files'], edit: { [workbench]: withoutWorkerStart } },
	{ name: 'added file: packed files are read with fetch', breaks: noExtensions, edit: { [workbench]: swap('registerProvider("chrome-extension"', 'registerProvider("unused"') } },
	{ name: 'patch 02: extension host in a sandboxed page', breaks: noExtensions, edit: { [hostPage]: original(hostPage.slice(code.length)) } },
	{ name: 'patch 03: shared memory in the extension host', breaks: ['TypeScript across files'], edit: { [workbench]: swap('cross-origin-isolated *;', 'cross-origin-isolated;') } },
	{ name: 'patch 04: webviews load packed files directly', breaks: ['notebook output'], edit: { [workbench]: swap('.scheme==="chrome-extension"', '.scheme==="unused"'), [extensionHost]: swap('.scheme==="chrome-extension"', '.scheme==="unused"') } },
	{ name: 'patch 05: webview content in a sandboxed page', breaks: ['Markdown preview', 'notebook output'], edit: { 'editor/webview/index.html': original(webviewPage) } },
	{ name: 'manifest: credentialless instead of require-corp', breaks: ['pictures from other sites'], edit: { 'manifest.json': swap('credentialless', 'require-corp') } },
	{ name: 'manifest: clipboardRead', breaks: ['Paste command'], edit: { 'manifest.json': swap('"clipboardRead"', '') } },
];

/** @param {Awaited<ReturnType<typeof openEditor>>} editor */
async function check(editor) {
	const broken = [];
	const works = async (name, test, ms = 15000) => { try { await until(name, test, ms); } catch { broken.push(name); } };
	const { page } = editor;
	const lines = '.editor-group-container.active .editor-instance .view-lines';
	const inWebview = test => async () => {
		for (const frame of page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
			if (await frame.evaluate(test).catch(() => false)) return true;
		}
	};

	await editor.open('src/index.ts', { preview: false });
	await works('TypeScript across files', async () => JSON.stringify(await editor.commandOn('_executeHoverProvider', 'src/index.ts', { lineNumber: 3, column: 24 })).includes('Adds two numbers'));

	await editor.write('a.txt', 'one\ntwo\nthree\n');
	await editor.write('b.txt', 'one\n2\nthree\nfour\n');
	await page.evaluate(() => { const { commands, URI } = globalThis.editor; commands.executeCommand('vscode.diff', URI.parse('memfs:/project/a.txt'), URI.parse('memfs:/project/b.txt')); });
	await works('comparing files', () => page.evaluate(() => document.querySelectorAll('.line-insert').length > 0));

	await editor.open('README.md', { preview: false });
	await until('the file', async () => (await editor.text(lines)).includes('# Demo container'));
	await editor.start('markdown.showPreview');
	await works('Markdown preview', inWebview(() => document.querySelector('img')?.naturalWidth === 96 && parseFloat(getComputedStyle(document.querySelector('h1')).borderBottomWidth) > 0));

	await editor.write('demo.ipynb', JSON.stringify({
		cells: [{ cell_type: 'code', execution_count: 1, metadata: {}, source: ['1'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['text output\n'] }] }],
		metadata: { language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 5,
	}));
	await editor.open('demo.ipynb', { preview: false });
	await editor.clickInDialog('Open Notebook'); // it asks whether to trust the file
	await works('notebook output', inWebview(() => document.body.innerText.includes('text output')));
	await editor.command('workbench.action.closeAllEditors');

	await editor.open('index.html', { preview: false });
	await until('the file', async () => (await editor.text(lines)).includes('<h1>'));
	await page.click(lines);
	await editor.selectAll();
	await editor.command('editor.action.clipboardCopyAction');
	await sleep(500);
	await editor.goToEnd();
	await editor.start('editor.action.clipboardPasteAction');
	await works('Paste command', async () => (await editor.text(lines)).split('<h1>').length === 3, 5000);

	await editor.command('workbench.extensions.search', 'vim');
	await works('pictures from other sites', () => page.evaluate(() => [...document.querySelectorAll('.extensions-list img.icon')].some(i => i.src.startsWith('https:') && i.naturalWidth > 0)), 20000);
	return broken;
}

async function takeAway({ name, breaks, edit }) {
	const copy = fs.mkdtempSync(path.join(workDir, 'tmp-take-away-'));
	try {
		linkFolder(testExtensionDir, copy, { change: (name, source) => edit[name]?.(fs.readFileSync(source, 'utf8')) });
		let editor, broken;
		try {
			editor = await openEditor({ extension: copy });
		} catch {
			broken = noExtensions; // the demo container never answered
		}
		if (editor) {
			try { broken = await check(editor); } finally { await editor.close(); }
		}
		const expected = JSON.stringify([...broken].sort()) === JSON.stringify([...breaks].sort());
		if (!expected) process.exitCode = 1;
		console.log(`${expected ? 'as expected' : 'UNEXPECTED '}  without ${name}. Stops working: ${broken.join(', ') || 'nothing'}`);
	} finally {
		fs.rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}
}

const queue = changes.filter(c => c.name.includes(process.argv[2] ?? ''));
await Promise.all([1, 2, 3].map(async () => { while (queue.length) await takeAway(queue.shift()); }));
fs.rmSync(originals, { recursive: true, force: true });
