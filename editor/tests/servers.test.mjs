// A server that an installed extension starts, in a view of the extension and in a tab of the browser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const commands = ['view', 'browser', 'program'].map(name => ({ command: `serving.${name}`, title: name }));
const pack = make('serving', { contributes: { commands } }, `const vscode = require('vscode');
const server = require('http').createServer((request, response) => {
	response.setHeader('content-type', 'text/html');
	response.end('<title>Served</title><p>from ' + request.headers.host + request.url + '</p>');
});
const port = new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
exports.activate = ({ subscriptions }) => subscriptions.push(
	vscode.commands.registerCommand('serving.view', async () => {
		const panel = vscode.window.createWebviewPanel('serving', 'Serving', 1, { enableScripts: true });
		const address = await vscode.env.asExternalUri(vscode.Uri.parse('http://127.0.0.1:' + await port + '/a?b=1'));
		panel.webview.html = '<iframe style="width: 90%" src="' + address.toString() + '"></iframe>';
		return address.toString();
	}),
	vscode.commands.registerCommand('serving.browser', async () => {
		void vscode.env.openExternal(vscode.Uri.parse('http://localhost:' + await port + '/tab'));
	}),
	vscode.commands.registerCommand('serving.program', async (program, address) => {
		const run = require('child_process').spawn('sh', ['-c', program + ' "$1"', 'sh', address ?? 'http://127.0.0.1:' + await port + '/program']);
		let errors = '';
		run.stderr.on('data', part => errors += part);
		return new Promise(done => run.on('close', status => done([status, errors])));
	}),
);
exports.deactivate = () => server.close();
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

test('a view of the extension shows it', async () => {
	await until('its command', () => shop.command('serving.view').then(() => true), 60_000);
	const seen = await until('the page in the view', async () => {
		for (const frame of shop.page.frames()) {
			const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
			if (/^from /.test(text)) return { text, address: frame.url() };
		}
	}, 60_000);
	// The server hears the name that it knows.
	assert.match(seen.text, /^from localhost:\d+\/a\?b(=|%3D)1/);
	assert.match(seen.address, /^http:\/\/\d+\.cauldron\.localhost:\d+\/a/);
});

/** Waits for a new tab with this path, and for what the server has put into it. */
async function opens(path, start) {
	const { browser } = home;
	const before = new Set(browser.targets());
	const started = start();
	const tab = await until('the tab', () => browser.targets().find(target => !before.has(target) && target.type() === 'page' && target.url().endsWith(path)), 30_000);
	assert.match(tab.url(), /^http:\/\/\d+\.cauldron\.localhost:\d+\//);
	const page = await tab.page();
	await until('its text', async () => (await page.evaluate(() => document.body.innerText)).startsWith('from localhost:'), 30_000);
	return started;
}
test('it opens in a tab of the browser', () => opens('/tab', () => void shop.command('serving.browser').catch(() => {})));

test('a program of the extension opens it too, as with a browser on a PC', async () => {
	for (const program of ['"$BROWSER"', '/opt/cauldron/bin/xdg-open']) {
		// One right after another needs a yes: see opening.test.mjs.
		await sleep(10_000);
		assert.deepEqual(await opens('/program', () => shop.command('serving.program', program)), [0, '']);
	}
});

test('it opens nothing but pages', async () => {
	const tabs = () => home.browser.targets().filter(target => target.type() === 'page').map(target => target.url()).sort();
	const before = tabs();
	for (const address of ['file:///etc/passwd', 'command:workbench.action.terminal.new', 'vscode:extension/a.b', '/etc/passwd', 'javascript:alert(1)']) {
		assert.deepEqual(await shop.command('serving.program', '/opt/cauldron/bin/xdg-open', address).then(([status]) => status), 1, address);
	}
	assert.deepEqual(tabs(), before);
});
