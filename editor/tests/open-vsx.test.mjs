// Installs an extension from Open VSX with a click, and checks that its code runs in the window of a project, also after a
// reload. A window without a project says when it runs. Needs the network.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const files = {
	'.cauldron': 'dev:\n  image: debian:stable-slim\n',
	'first.txt': 'The first line\nThe second line\n',
	'second.txt': 'Another file\n',
};

let home, shop;
before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files);
});
after(() => home?.close());

const open = file => shop.page.evaluate(file => { globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(file), { preview: false }); }, `/workspaces/shop/${file}`);
const mode = name => until(`the mode ${name} in the status bar`, async () => (await shop.text('.statusbar-item')).includes(`-- ${name} --`), 60_000);
const lines = '.editor-group-container.active .editor-instance .view-lines';

/** The row of Vim in the list of extensions. */
async function rowIn(window, words) {
	await window.command('workbench.extensions.search', words);
	return until('Vim in the list', async () => {
		for (const row of await window.page.$$('.extensions-list .monaco-list-row')) {
			if (await row.evaluate(row => row.querySelector('.publisher-name')?.textContent === 'vscodevim')) return row;
		}
	}, 20_000);
}

test('the search shows extensions with their icons', async () => {
	await rowIn(shop, 'vim');
	await until('an icon', () => shop.page.evaluate(() => [...document.querySelectorAll('.extensions-list img.icon')].some(i => i.src.startsWith('https:') && i.naturalWidth > 0)), 20_000);
});

test('a click installs Vim, and it handles the keyboard', async () => {
	await until('the button', async () => (await (await rowIn(shop, 'vim')).$('.action-label.install:not(.disabled)'))?.click().then(() => true));
	await shop.clickInDialog('Trust Publisher & Install');
	await open('first.txt');
	await mode('NORMAL');
	await shop.page.click(lines);
	await shop.page.keyboard.type('ggdd', { delay: 50 });
	await until('the first line to be gone', async () => {
		const text = await shop.text(lines);
		return text.includes('The second line') && !text.includes('The first line');
	});
	await shop.page.keyboard.type('i', { delay: 50 });
	await mode('INSERT');
});

test('it is still there after a reload', async () => {
	await shop.reload();
	await open('second.txt');
	await mode('NORMAL');
});

test('a window without a project says when Vim runs', async () => {
	await home.reload();
	const row = await rowIn(home, '@installed vim');
	await until('the reason', async () => (await row.evaluate(row => row.textContent)).includes('Needs an environment'));
});

test('requests went to Open VSX and to nobody at Microsoft', () => {
	const hosts = [...new Set([...home.requests, ...shop.requests].map(url => new URL(url).host))];
	assert.ok(hosts.includes('open-vsx.org'));
	assert.deepEqual(hosts.filter(h => /microsoft|visualstudio|vsassets|vscode-cdn|github/.test(h)), []);
});
