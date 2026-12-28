// Files of an installed extension in its webview: from the page itself, and those that its scripts ask for later.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const page = `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src \${source}; img-src \${source}; font-src \${source}; connect-src \${source}; script-src 'nonce-abc' \${source};">
<link rel="stylesheet" href="\${at('look.css')}"></head><body>
<template><script type="module" nonce="abc" src="\${at('late.js')}"></script></template><p>\${started}</p>
<script nonce="abc">addEventListener('load', () => document.head.append(document.querySelector('template').content.cloneNode(true)));</script>
</body></html>`;
const files = {
	'look.css': 'body { background-image: url("dot.svg"); padding-top: 7px; }\n',
	'dot.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>\n',
	'late.js': `import { word } from './neighbour.js';
const later = await import('./later.js');
const text = await (await fetch(new URL('note.txt', import.meta.url))).text();
const picture = new Image(); picture.src = new URL('dot.svg', import.meta.url); await picture.decode();
document.body.append([word, later.word, text.trim(), picture.naturalWidth, getComputedStyle(document.body).paddingTop].join(' '));
`,
	'neighbour.js': "export const word = 'neighbour';\n",
	'later.js': "export const word = 'later';\n",
	'note.txt': 'fetched\n',
};
const pack = make('views', { activationEvents: ['onWebviewPanel:views'], contributes: { commands: [{ command: 'views.show', title: 'Show' }, { command: 'views.empty', title: 'Show an Empty One' }], viewsContainers: { activitybar: [{ id: 'side', title: 'Side', icon: 'media/dot.svg' }] }, views: { side: [{ type: 'webview', id: 'views.side', name: 'Side' }] } }, files }, `const vscode = require('vscode');
const started = 'started ' + Date.now();
exports.activate = ({ subscriptions, extensionUri }) => { const fill = panel => {
	const { webview } = panel;
	panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'dot.svg');
	const at = name => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name)), source = webview.cspSource;
	webview.html = \`${page.replaceAll('`', '\\`')}\`;
};
subscriptions.push(vscode.window.registerWebviewPanelSerializer('views', { deserializeWebviewPanel: async panel => fill(panel) }),
vscode.commands.registerCommand('views.show', () => fill(vscode.window.createWebviewPanel('views', 'Views', 1, { enableScripts: true }))),
vscode.window.registerWebviewViewProvider('views.side', { resolveWebviewView: ({ webview }) => { webview.options = { enableScripts: true }; webview.html = '<p>beside it since ' + started + '</p>'; } }),
vscode.commands.registerCommand('views.isWindowFocused', () => vscode.window.state.focused),
vscode.commands.registerCommand('views.empty', () => {
	const { webview } = vscode.window.createWebviewPanel('empty', 'Empty', 1, { enableScripts: true });
	webview.html = '<!DOCTYPE html><html><body><img src="' + webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'gone.svg')) + '"><script src="' + webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'gone.js')) + '"></script></body></html>';
})); };
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	await store.install(shop, pack);
});
after(async () => {
	await home?.close();
	store?.close();
});

const texts = () => Promise.all(shop.page.frames().map(frame => frame.evaluate(() => document.body?.innerText ?? '').catch(() => '')));
const shows = async () => {
	await until('its command', () => shop.command('views.show').then(() => true), 60_000);
	await until('what the late script wrote', async () => (await texts()).some(text => text.includes('neighbour later fetched 8 7px')), 30_000);
};

test('a script that the page adds later finds its neighbours, and files, pictures and styles come', shows);

test('the icon of its tab comes from the store', async () => {
	const icon = () => shop.page.evaluate(() => [...document.querySelectorAll('.tab .monaco-icon-label-iconpath')].map(e => getComputedStyle(e).backgroundImage).find(image => image.includes('dot.svg')));
	await until('the icon', icon);
	assert.match(await icon(), /^url\("https:\/\/[^"]*\/by-views\/views\/1\.0\.0[^"]*\/extension\/media\/dot\.svg"\)/);
});

test('it does so again after a reload', async () => {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
	await shows();
});

test('an open one comes back when the extensions start again, and nobody hears that it misses something', async () => {
	const found = async () => (await texts()).map(text => /started \d+/.exec(text)?.[0]).filter(Boolean).sort();
	const before = await found();
	await shop.start('workbench.action.restartExtensionHost');
	await until('the new ones', async () => (await found()).at(-1) > before.at(-1) && (await texts()).some(text => text.includes('neighbour later fetched 8 7px')), 60_000);
	await sleep(2000);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /misses its file/);
});

test('the window still has the focus when the extensions start again while somebody works in a view in the side bar', async () => {
	const side = async () => (await texts()).map(text => /beside it since (started \d+)/.exec(text)?.[1]).find(Boolean);
	await shop.start('views.side.focus');
	const before = await until('the view', side);
	await (await shop.page.evaluateHandle(() => [...document.querySelectorAll('iframe.webview')].find(one => one.checkVisibility() && one.getBoundingClientRect().left < 200))).asElement().click();
	await until('the focus in it', () => shop.page.evaluate(() => document.activeElement?.matches('iframe.webview')));
	await shop.start('workbench.action.restartExtensionHost');
	await until('the new one', async () => (await side() ?? before) > before, 60_000);
	await sleep(1000);
	// Somebody goes on in the editor.
	await shop.page.click('.tab.active');
	await sleep(1000);
	// VS Code's Git, for example, only looks for changes in a window that has the focus.
	assert.deepEqual([await shop.page.evaluate(() => document.hasFocus()), await shop.command('views.isWindowFocused')], [true, true]);
});

test('one that misses a script says so, with a way to the log', async () => {
	await shop.command('views.empty');
	await until('the notice', async () => (await shop.text('.notifications-toasts')).includes("A view of 'by-views.views' misses its file gone.js, and may stay empty."));
	// A picture that is missing is no reason to tell anybody.
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /gone\.svg/);
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(button => button.textContent === 'Show Log').click());
	await until('the log of the host', async () => /Extension Host/.test(await shop.text('.part.panel .title-actions')));
});
