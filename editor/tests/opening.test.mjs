// Pages that installed extensions and their programs open in a tab of the browser. A new tab is in front at once, and its
// page has the logins of the person, so this is about who decides that. Here, the browser blocks tabs that nobody has
// clicked for, as it does for people.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const XDG_OPEN = '/opt/cauldron/bin/xdg-open';
const commands = ['program', 'many', 'late', 'link', 'open'].map(name => ({ command: `opening.${name}`, title: name }));
const pack = make('opening', { contributes: { commands } }, `const vscode = require('vscode');
const server = require('http').createServer((request, response) => {
	response.setHeader('content-type', 'text/html');
	response.end('<title>Served</title><p>from ' + request.headers.host + request.url + '</p>');
});
const port = new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const own = async path => 'http://127.0.0.1:' + await port + path;
/** Its exit code. */
const run = async address => {
	const program = require('child_process').spawn('${XDG_OPEN}', [address]);
	return new Promise(done => program.on('close', done));
};
const open = address => vscode.env.openExternal(vscode.Uri.parse(address));
const register = (name, does) => vscode.commands.registerCommand('opening.' + name, does);
exports.activate = ({ subscriptions }) => subscriptions.push(
	register('program', async address => await run(address ?? await own('/program')) === 0),
	register('many', async () => {
		const page = await own('/many');
		return Promise.all(Array.from({ length: 10 }, async (_, i) => i % 2 ? open(page) : await run(page) === 0));
	}),
	register('late', async wait => {
		const page = await own('/late');
		setTimeout(() => run(page), wait);
	}),
	// Nobody sees where it leads. The wall only lets a list of commands through.
	register('link', address => {
		const panel = vscode.window.createWebviewPanel('opening', 'Link', 1, { enableScripts: true, enableCommandUris: ['vscode.open'] });
		panel.webview.html = '<a href="' + address + '">Next</a>';
	}),
	register('open', (address, command) => command ? vscode.commands.executeCommand(command, vscode.Uri.parse(address)) : open(address)),
);
exports.deactivate = () => server.close();
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare, blocksTabs: true });
	await home.run('other', { options: '-p 8099:8099', command: 'nc -lk -p 8099 -e echo hello', ms: 120_000 });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	await store.install(shop, pack);
});
after(async () => {
	await home?.close();
	store?.close();
});

const pages = () => home.browser.targets().filter(target => target.type() === 'page').length;
const notice = () => shop.text('.notifications-toasts');
async function asks(text = 'An extension wants to open 127.0.0.1') {
	// The browser draws nothing in a tab that is behind another one. A person sees the question when they come back.
	await shop.page.bringToFront();
	await until(`the question "${text}"`, async () => (await notice()).includes(text), 30_000);
}

/** What `start` returns, and how many tabs it opens. */
async function tries(start) {
	const before = pages();
	const answer = await start();
	await sleep(1500);
	return { answer, tabs: pages() - before };
}
/** Waits for a new tab with this path, and for what the server has put into it. */
async function opens(path, start) {
	const { browser } = home;
	const before = new Set(browser.targets());
	const started = start();
	const tab = await until('the tab', () => browser.targets().find(target => !before.has(target) && target.type() === 'page' && target.url().endsWith(path)), 30_000);
	const page = await tab.page();
	await until('its text', async () => (await page.evaluate(() => document.body.innerText)).startsWith('from localhost:'), 30_000);
	await shop.page.bringToFront();
	return started;
}
/** Shows a view with a link to `address`, and clicks at it as a person does. */
async function clickLink(address) {
	await shop.command('opening.link', address);
	const link = await until('the link', async () => {
		for (const frame of shop.page.frames()) {
			const found = await frame.$('a').catch(() => null);
			if (found && (await found.evaluate(a => a.getAttribute('href'))) === address) return found;
		}
	}, 30_000);
	await sleep(1000);
	await link.click();
	await sleep(3000);
	await shop.command('workbench.action.closeActiveEditor');
	return false;
}
async function sayYes() {
	// The notice slides in, and the click would miss.
	await sleep(1000);
	await shop.page.click('.notifications-toasts .monaco-button');
}
async function sayNo() {
	await sleep(1000);
	await shop.command('notifications.clearAll');
}

test('after a click, a page of the project opens', async () => {
	await until('its command', () => shop.command('opening.open', 'http://example.invalid', 'opening.nothing').catch(({ message }) => /opening\.nothing/.test(message)), 60_000);
	assert.equal(await opens('/program', () => shop.command('opening.program')), true);
});

test('ten at once open one tab, and ask once for the others', async () => {
	await sleep(10_000);
	const all = tries(() => shop.command('opening.many'));
	await sleep(3000);
	await asks();
	assert.equal(await shop.page.$$eval('.notifications-toasts .notification-toast', toasts => toasts.length), 1);
	await sayNo();
	const { answer, tabs } = await all;
	assert.equal(tabs, 1);
	assert.equal(answer.filter(Boolean).length, 1);
	await shop.page.bringToFront();
});

test('after a no, nothing comes by itself, and a click is asked about', async () => {
	await shop.command('opening.late', 7000);
	assert.equal((await tries(() => sleep(10_000))).tabs, 0);
	assert.equal(await notice(), '');
	const answer = shop.command('opening.program');
	await asks();
	await opens('/program', sayYes);
	assert.equal(await answer, true);
});

test('without a click, there is a question', async () => {
	await shop.command('opening.late', 7000);
	// Whatever a test runs in the page counts as a click for the browser, so it must not look until then.
	assert.equal((await tries(() => sleep(10_000))).tabs, 0);
	await asks('/late');
	await opens('/late', sayYes);
});

test('while somebody types, nothing comes in front', async () => {
	await shop.page.evaluate(() => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.parse('file:///workspaces/shop/README.md')));
	await until('the file', () => shop.page.$('.editor-instance .view-line'));
	await sleep(4000);
	await shop.page.click('.editor-instance .view-line');
	await shop.command('opening.late', 7000);
	const before = pages();
	for (let time = 0; time < 50; time++) {
		await shop.page.keyboard.type('a');
		await sleep(200);
	}
	assert.equal(pages(), before);
	// The notice has not taken a key.
	assert.match(await shop.text('.editor-instance .view-lines'), /a{50}/);
	await asks('/late');
	await opens('/late', sayYes);
});

test('a page of another container needs a yes, whichever way an extension opens it', async () => {
	const address = 'http://localhost:8099/order?all=1', other = `http://8099.${new URL(home.server.origin).host}/order?all=1`;
	const ways = {
		'a program': () => shop.command('opening.program', address),
		openExternal: () => shop.command('opening.open', address),
		'its other address': () => shop.command('opening.open', other),
		'a command': () => shop.command('opening.open', address, 'vscode.open').then(() => false),
		'a link in a view': () => clickLink(address),
		'a link with a command': () => clickLink(`command:vscode.open?${encodeURIComponent(JSON.stringify([address]))}`),
	};
	// Somebody has just typed in the step before. This click ends it.
	await shop.page.click('.editor-instance .view-line');
	for (const [name, way] of Object.entries(ways)) {
		const tried = tries(way);
		await asks('outside of this environment').catch(error => { throw new Error(`${name}: ${error.message}`); });
		await sayNo();
		assert.deepEqual(await tried, { answer: false, tabs: 0 }, name);
	}
});

test('no page of Cauldron opens, not even with a question', async () => {
	for (const path of ['/#ws://127.0.0.1:1', '/?project=shop', '/everything.html']) {
		const address = home.server.origin + path;
		const ways = {
			'a program': () => shop.command('opening.program', address),
			openExternal: () => shop.command('opening.open', address),
			'a link in a view': () => clickLink(address),
		};
		for (const [name, way] of Object.entries(ways)) {
			assert.deepEqual(await tries(way), { answer: false, tabs: 0 }, `${name}: ${path}`);
			assert.equal(await notice(), '', `${name}: ${path}`);
		}
	}
});
