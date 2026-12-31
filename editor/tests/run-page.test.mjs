// The page of a program that somebody has started with F5. They have clicked for it, however long its server needs, so it
// opens inside of Cauldron without a question. Whatever an extension starts or opens asks as before: see opening.test.mjs.
// On the real machine, where the browser blocks tabs that nobody has clicked for, as it does for people.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const FOLDER = '/workspaces/shop';
/** For so long, the browser counts a key as a click, and whatever a test runs in the page as well. */
const CLICK = 6000;
const commands = ['late', 'launch', 'press', 'again'].map(name => ({ command: `helper.${name}`, title: name }));
const pack = make('helper', { contributes: { commands } }, `
	const vscode = require('vscode');
	const server = require('http').createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('from the helper'); });
	const port = new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
	const register = (name, does) => vscode.commands.registerCommand('helper.' + name, does);
	exports.activate = ({ subscriptions }) => subscriptions.push(
		register('late', async () => { const page = 'http://127.0.0.1:' + await port + '/late'; setTimeout(() => vscode.env.openExternal(vscode.Uri.parse(page)), ${CLICK}); }),
		register('launch', () => vscode.debug.startDebugging(vscode.workspace.workspaceFolders[0], 'Server')),
		register('again', () => vscode.commands.executeCommand('workbench.action.debug.restart')),
		register('press', () => vscode.commands.executeCommand('workbench.action.debug.start')),
	);
	exports.deactivate = () => server.close();`);
/** The server waits until somebody lets it, as one does that has much to do first. */
const files = {
	'.cauldron': 'dev:\n  image: node:24-alpine\n',
	'notes.txt': 'x\n',
	'server.js': `const fs = require('fs');
const server = require('http').createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('from the shop'); });
const wait = setInterval(() => {
	if (!fs.existsSync('/tmp/ready')) return;
	clearInterval(wait);
	server.listen(3000, () => console.log('listening on 3000'));
}, 100);
`,
	'idle.js': 'setInterval(() => {}, 1000);\n',
};
let home, shop, store;
const { open, isOver } = hands(() => shop, FOLDER);
// These go through the other window, so they are no click in this one.
const inside = script => home.exec('shop-dev', script);
const isReady = () => inside('touch /tmp/ready');
const said = () => shop.text('.notifications-toasts');
const tabs = () => home.browser.targets().filter(target => target.type() === 'page').length;
const shows = text => until(`a page inside with "${text}"`, async () => {
	for (const frame of shop.page.frames()) if (await frame.evaluate(text => document.body?.innerText === text, text).catch(() => false)) return true;
}, 60_000);

const server = { name: 'Server', type: 'node', request: 'launch', program: `${FOLDER}/server.js`, serverReadyAction: { action: 'openExternally', pattern: 'listening on ([0-9]+)', uriFormat: 'http://localhost:%s/' } };
async function configure(...configurations) {
	const [compounds, others] = [configurations.filter(one => one.configurations), configurations.filter(one => !one.configurations)];
	const launch = { version: '0.2.0', configurations: others.length ? others : [server], compounds };
	await inside(`rm -f /tmp/ready; mkdir -p ${FOLDER}/.vscode && printf %s '${JSON.stringify(launch)}' > ${FOLDER}/.vscode/launch.json`);
	await sleep(1500);
}
const runs = () => until('the program', async () => (await inside('ps -o args')).split('\n').some(line => /node.*server\.js/.test(line)), 60_000);
async function pressF5(start = () => shop.page.keyboard.press('F5')) {
	await open('notes.txt');
	await shop.page.click('.editor-instance .view-line');
	await start();
	await runs();
	await until('the toolbar', () => shop.page.evaluate(() => document.querySelector('.debug-toolbar')?.checkVisibility()), 60_000);
}
/** There is a question, and the person says yes. Then it is a tab of the browser. */
async function asks(address) {
	await shop.page.bringToFront();
	await until(`the question for ${address}`, async () => (await said()).includes(address), 60_000);
	const before = tabs();
	// The notice slides in, and the click would miss.
	await sleep(1000);
	await shop.page.click('.notifications-toasts .monaco-button');
	await until('its tab', () => tabs() > before);
	await shop.page.bringToFront();
}
async function stop() {
	await shop.start('workbench.action.debug.stop');
	await isOver();
	await shop.command('workbench.action.files.save');
	await shop.command('workbench.action.closeAllEditors');
	await inside('rm -f /tmp/ready');
}

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare, blocksTabs: true });
	await home.run('other', { options: '-p 8099:8099', command: 'nc -lk -p 8099 -e echo hello', ms: 120_000 });
	shop = await openProject(home, files);
	await store.install(shop, pack);
	await configure();
});
after(async () => {
	await home?.close();
	store?.close();
});
/** With SHOTS=folder, a test that fails leaves a picture. The next one begins without its program. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop?.page.screenshot({ path: path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-').slice(0, 40)}.png`) }).catch(() => {});
		await stop().catch(() => {});
		await configure();
		throw error;
	}
});

test('it opens when the server is there, and whoever types goes on typing', async () => {
	const before = tabs();
	await pressF5();
	await sleep(CLICK);
	await shop.page.click('.editor-instance .view-line');
	await isReady();
	const isThere = shows('from the shop');
	for (let time = 0; time < 50; time++) {
		await shop.page.keyboard.type('a');
		await sleep(200);
	}
	await isThere;
	assert.match(await shop.text('.editor-instance .view-lines'), /a{50}/);
	assert.ok(await shop.page.evaluate(() => !!document.activeElement?.closest('.editor-instance')), 'the keys still go into the file');
	assert.doesNotMatch(await said(), /wants to open/);
	assert.equal(tabs(), before);
});

test('a second page of the same run asks', async () => {
	const answer = shop.command('_cauldron.openPage', 'http://localhost:3000/second');
	await asks('localhost:3000/second');
	assert.equal(await answer, true);
	await stop();
});

test('an extension that opens a page meanwhile asks, and the run still has its own', async () => {
	await pressF5();
	await shop.command('helper.late');
	await sleep(CLICK + 1500);
	await asks('/late');
	await isReady();
	await shows('from the shop');
	assert.doesNotMatch(await said(), /wants to open/);
	await stop();
});

/** What somebody else does with F5, so that the same page is no question. */
const byHand = {
	'the list of commands': async () => {
		await shop.page.keyboard.press('F1');
		await until('the list', () => shop.page.evaluate(() => document.activeElement?.closest('.quick-input-widget') && true));
		await shop.page.keyboard.type('Debug: Start Debugging');
		// The list has others that sound like it, also above it.
		const chosen = () => shop.page.evaluate(() => document.querySelector('.quick-input-widget .monaco-list-row.focused .label-name')?.textContent);
		await until('the command', async () => {
			if (await chosen() === 'Debug: Start Debugging') return true;
			await shop.page.keyboard.press('ArrowDown');
		});
		await shop.page.keyboard.press('Enter');
	},
	'the button of the view': async () => {
		await shop.command('workbench.view.debug');
		await (await shop.page.waitForSelector('.start-debug-action-item .codicon-debug-start')).click();
	},
};
for (const [name, start] of Object.entries(byHand)) {
	test(`it opens after ${name} too`, async () => {
		await pressF5(start);
		await sleep(CLICK);
		await isReady();
		await shows('from the shop');
		assert.doesNotMatch(await said(), /wants to open/);
		await stop();
	});
}

/** `begin` is what the person has done before that. */
const starts = {
	launch: ['itself'],
	press: ['with the command of F5'],
	again: ['with the command for a restart, after an F5 without a program', async () => {
		await configure({ ...server, type: 'nothing' });
		await open('notes.txt');
		await shop.page.keyboard.press('F5');
		await until('that it cannot start', () => shop.page.evaluate(() => !!document.querySelector('.monaco-dialog-box')), 30_000);
		await shop.page.keyboard.press('Escape');
		await configure();
	}],
	'again ': ['with the command for a restart, after a compound', async () => {
		const hidden = { presentation: { hidden: true } };
		await configure({ ...server, ...hidden }, { name: 'Idle', type: 'node', request: 'launch', program: `${FOLDER}/idle.js`, ...hidden }, { name: 'Both', configurations: ['Server', 'Idle'], stopAll: true });
		await pressF5();
		await sleep(CLICK);
		await isReady();
		await shows('from the shop');
		assert.doesNotMatch(await said(), /wants to open/);
		await stop();
		await until('the end of both', async () => !/server\.js|idle\.js/.test(await inside('ps -o args')), 30_000);
		await configure();
	}],
};
for (const [command, [how, begin]] of Object.entries(starts)) {
	test(`a run that an extension starts ${how} asks`, async () => {
		await begin?.();
		await open('notes.txt');
		await shop.command(`helper.${command.trim()}`);
		await runs();
		await sleep(CLICK);
		await isReady();
		await sleep(3000);
		await asks('localhost:3000');
		await stop();
	});
}

test('a page of another project asks although somebody has pressed F5, and a no to it is none to the own one', async () => {
	await configure({ ...server, serverReadyAction: { ...server.serverReadyAction, uriFormat: 'http://localhost:8099/?%s' } });
	await pressF5();
	await isReady();
	await until('the question', async () => (await said()).includes('outside of this environment'), 60_000);
	await shop.command('notifications.clearAll');
	await stop();
	await configure();
	await pressF5();
	await sleep(CLICK);
	await isReady();
	await shows('from the shop');
	await stop();
});
