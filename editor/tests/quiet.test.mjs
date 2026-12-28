// The page starts without an error in its console. If one part of VS Code fails while it starts, everything that it would
// have added after that point is missing, such as commands and entries of menus, and nobody sees a message.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

let home, shop;
before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, { 'README.md': 'hello\n' });
});
after(() => home?.close());

const errors = ({ log }) => log.filter(line => /^(error|uncaught): /.test(line));
/** VS Code adds its last parts some seconds after the page is there, when nothing else is to be done. */
async function calm(window) {
	let count;
	await until('a console that says nothing more', async () => {
		if (window.log.length === count) return true;
		count = window.log.length;
		await sleep(5000);
	}, 90_000);
}

test('the first page starts without an error', async () => {
	await calm(home);
	assert.deepEqual(errors(home), []);
});

test('a project starts without an error', async () => {
	await calm(shop);
	assert.deepEqual(errors(shop), []);
});

test('it comes back without an error', async () => {
	// What the old page says while it closes is of no interest: VS Code calls it an error that a page cannot wait then.
	await shop.page.close();
	const again = await home.openWindow('?project=shop');
	await until('the editor', () => again.page.evaluate(() => !!globalThis.editor), 60_000);
	await calm(again);
	assert.deepEqual(errors(again), []);
});
