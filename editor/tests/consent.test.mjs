// Extensions once ran without Node, for whoever had chosen that. An update does not let theirs start programs before they
// have said so: see overlay/src/vs/code/browser/installedExtensions/consent.ts. Nobody else is asked.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const starts = make('starts', { activationEvents: ['*'] }, "exports.activate = () => new Promise(done => require('child_process').exec('echo started | tee -a /tmp/starts', done));\n");
const QUESTION = "Extensions can now start programs in the environment's container.";
let home, shop, store;

before(async () => {
	store = await desktopExtensions([starts]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
});
after(async () => {
	await home?.close();
	store?.close();
});

const times = async () => (await home.exec('shop-dev', 'cat /tmp/starts 2>&1; true')).split('\n').filter(line => line === 'started').length;
const asks = async (window = shop) => (await window.text('.monaco-dialog-box')).includes(QUESTION);
/** From an older Cauldron, with its setting `extensions.runAsOnDesktop`. */
const chose = value => shop.page.evaluate(value => localStorage.setItem('cauldron.desktopExtensions', value), value);
async function reload() {
	await shop.page.reload();
	await until('the editor', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
}
const runs = async more => until('the program of the extension', async () => (await times()) === more, 90_000);
/** Longer than an extension needs. */
async function staysOff(before) {
	await sleep(15_000);
	assert.equal(await times(), before);
}
async function answer(name, window = shop) {
	await window.page.evaluate(name => [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(({ textContent }) => textContent === name).click(), name);
	await until('the end of the question', async () => !await asks(window));
}

test('whoever never touched the setting, or had it on, is not asked', async () => {
	await store.install(shop, starts);
	await runs(1);
	assert.equal(await asks(), false);
	await chose('on');
	await reload();
	await runs(2);
	assert.equal(await asks(), false);
});

test('whoever had it off is asked first, and again after a reload without an answer', async () => {
	await chose('off');
	for (let time = 0; time < 2; time++) {
		await reload();
		await until('the question', asks, 60_000);
		await staysOff(2);
	}
});

test('with a no, they are off like any that somebody switches off', async () => {
	await answer('Keep Extensions Off');
	await staysOff(2);
	await reload();
	await staysOff(2);
	assert.equal(await asks(), false);
	await shop.command('workbench.extensions.installExtension', 'by-starts.starts', { enable: true });
	await runs(3);
});

test('with a yes, they start at once in all windows, and nobody asks again', async () => {
	await chose('off');
	await reload();
	await until('the question', asks, 60_000);
	// Only one window asks.
	const other = await home.openWindow('?project=shop');
	await until('the editor', () => other.page.evaluate(() => !!globalThis.editor), 60_000);
	await staysOff(3);
	assert.equal(await asks(other), false);
	await shop.page.bringToFront();
	await answer('Allow');
	await runs(5);
	await other.page.close();
	await reload();
	await runs(6);
	assert.equal(await asks(), false);
});

test('Escape is a no', async () => {
	await chose('off');
	await reload();
	await until('the question', asks, 60_000);
	await shop.page.keyboard.press('Escape');
	await until('the end of the question', async () => !await asks());
	await staysOff(6);
	assert.equal(await shop.page.evaluate(() => localStorage.getItem('cauldron.desktopExtensions')), null);
});
