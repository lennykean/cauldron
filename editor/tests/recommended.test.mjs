// The extensions that a dev container names are among VS Code's recommendations, and nothing asks to install them: see
// overlay/src/vs/workbench/contrib/extensions/browser/namedByProject.ts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

let home, shop, store;

before(async () => {
	store = await desktopExtensions([make('named'), make('other'), make('gone-themes', { publisher: 'somebody' })]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	const extensions = ['by-named.named', 'nobody.has-this'];
	shop = await openProject(home, { '.devcontainer/devcontainer.json': JSON.stringify({ image: 'alpine:3.20.5', customizations: { vscode: { extensions } } }) });
});
after(async () => {
	await home?.close();
	store?.close();
});
const rows = () => shop.page.$$eval('.extension-list-item', all => all.filter(one => one.getBoundingClientRect().width).map(one => one.querySelector('.name').textContent));
/** What the view says above its list. */
const line = () => shop.page.$$eval('.extensions-viewlet .message-container', all => all.find(one => one.getBoundingClientRect().width)?.innerText.trim());
const says = text => until(text, async () => (await line()) === text, 30_000).catch(async error => { throw new Error(`${error.message}. It says ${await line()}`); });
const shows = (expected, label = JSON.stringify(expected)) => until(label, async () => {
	const got = await rows();
	return got.length === expected.length && got.every((name, i) => name === expected[i]);
}, 30_000).catch(async error => { throw new Error(`${error.message}. It shows ${JSON.stringify(await rows())}`); });

test('they stand in the list, and the others do not', async () => {
	await shop.command('workbench.extensions.search', '@recommended:workspace');
	await shows(['named'], 'the extension that the project names');
	await says('nobody.has-this is not in Open VSX.');
	if (process.env.PICTURES) await shop.page.screenshot({ path: `${process.env.PICTURES}/recommended.png` });
});

test('whoever names one that the store does not have hears it', async () => {
	await shop.command('workbench.extensions.search', 'somebody.gone');
	await says('somebody.gone is not in Open VSX.');
	assert.equal(await shop.page.$eval('.extensions-viewlet .message a', link => link.href), 'https://open-vsx.org/?search=somebody.gone');
	await shows(['gone-themes'], 'one with a longer name is another one');
	if (process.env.PICTURES) await shop.page.screenshot({ path: `${process.env.PICTURES}/not-in-the-store.png` });
	await shop.command('workbench.extensions.search', '@id:a.one @id:b.two @id:c.three @id:d.four @id:by-other.other @id:cauldron.own');
	await says('a.one, b.two, c.three, and 1 more are not in Open VSX.');
	await shows(['other']);
	// This one is there, and nobody asks for the one of Cauldron.
	await shop.command('workbench.extensions.search', 'by-other.other');
	await shows(['other'], 'the one that is there');
	await sleep(2000);
	assert.equal(await line(), undefined);
	// Somebody is still typing.
	await shop.command('workbench.extensions.search', 'by-other.oth');
	await sleep(3000);
	assert.deepEqual([await rows(), await line()], [['other'], undefined]);
});

test('nothing asks to install them', async () => {
	// VS Code waits five seconds before it asks for those of `.vscode/extensions.json`.
	await sleep(7000);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /install/i);
});
