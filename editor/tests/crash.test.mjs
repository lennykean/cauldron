// The host of installed extensions is a program in the container, and anything there can end it. VS Code on a computer
// starts it again, twice within five minutes, and asks after that.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions, logs } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const pack = make('crash', { contributes: { commands: [{ command: 'crash.pid', title: 'Process' }] } }, `const vscode = require('vscode');
exports.activate = ({ subscriptions }) => subscriptions.push(vscode.commands.registerCommand('crash.pid', () => process.pid));
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	await store.install(shop, pack);
}, { timeout: 300_000 });
after(async () => {
	await home?.close();
	store?.close();
});

const pid = () => shop.page.evaluate(() => globalThis.editor.commands.executeCommand('crash.pid')).catch(() => undefined);
/** The number of the program can be the same again, as it is free. So this waits until the old one is gone. */
async function kill() {
	const id = await until('the extension', pid, 60_000);
	await home.exec('shop-dev', `kill -9 ${id}; while kill -0 ${id} 2> /dev/null; do sleep 0.1; done`);
}
const notices = () => shop.text('.notifications-toasts');

// It comes before the others: if it counted as a crash, the second one there would already be the third.
test('a container that is made again is no crash', { timeout: 240_000 }, async () => {
	const container = () => home.page.evaluate(() => globalThis.testEngine.docker.containers.inspect('shop-dev').then(({ Id, State }) => State.Running && Id, () => undefined));
	const old = await container();
	await until('the extension', pid, 60_000);
	await home.page.evaluate(() => globalThis.testEngine.cauldron.environments.rebuild('shop').then(events => events.cancel()));
	await until('the new container', async () => { const now = await container(); return now && now !== old; }, 120_000);
	await until('the extension in the new container', pid, 60_000);
	assert.doesNotMatch(await notices(), /ended unexpectedly/);
});

test('extensions come back after their program has ended', { timeout: 240_000 }, async () => {
	for (let time = 1; time <= 2; time++) {
		await kill();
		await until(`the extension after end ${time}`, pid, 60_000).catch(async error => {
			throw new Error(`${error.message}\n${await notices()}\n${await logs(home, 'shop-dev')}`);
		});
	}
	assert.doesNotMatch(await notices(), /3 times/);
});

test('after the third time, a person decides', { timeout: 240_000 }, async () => {
	await kill();
	await until('the question', async () => /ended unexpectedly 3 times/.test(await notices()), 30_000);
	assert.equal(await Promise.race([pid(), new Promise(resolve => setTimeout(resolve, 5000))]), undefined);
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(one => one.textContent === 'Restart Extensions').click());
	await until('the extension', pid, 60_000);
});
