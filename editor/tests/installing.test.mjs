// Installing extensions for the desktop, up to the moment when they run: what does not work says why, and leaves nothing.
// The extensions are made here, and the machine is a stand-in, except in the Chrome extension, which has none.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const packs = { whole: make('whole'), elsewhere: make('elsewhere', { __target: 'win32-x64' }), torn: make('torn', { isWhole: false }), forged: make('forged'), large: make('large', { files: { 'data.bin': randomBytes(12e6) } }) };
let store, home;

before(async () => {
	store = await desktopExtensions(Object.values(packs), { forged: ['forged'] });
	home = await openPage({ address: process.env.AS_EXTENSION ? '' : '?stand-ins', args: store.args, prepare: store.prepare });
});
after(async () => {
	await home?.close();
	store?.close();
});

const kept = () => home.page.evaluate(async () => (await caches.has('extension-packs')) ? (await (await caches.open('extension-packs')).keys()).map(({ url }) => url) : []);
const askedFor = name => store.requests.filter(address => address.endsWith('/vspackage') && address.includes(`/${name}/`)).length;
const page = '.extension-editor .header';

/** Opens the page of an extension, as a click in the list does, and returns a button there as soon as it can be used. */
async function button(name, kind) {
	await home.command('extension.open', `by-${name}.${name}`);
	await until(`the page of ${name}`, async () => (await home.text(`${page} .name`)).includes(name));
	return until(`the button to ${kind} ${name}`, () => home.page.$(`${page} .action-label.${kind}:not(.disabled)`));
}
async function clickInstall(name) {
	await (await button(name, 'install')).click();
	await home.clickInDialog('Trust Publisher & Install');
}

test('an extension without a build for the container says so before anybody can install it', async () => {
	await home.command('extension.open', 'by-elsewhere.elsewhere');
	await until('the reason', async () => (await home.text(`${page} .status`)).includes("There is no build of 'elsewhere' for Linux on arm64."));
	assert.ok(await home.page.$(`${page} .action-label.install.disabled`));
	assert.equal(askedFor('elsewhere'), 0);
});

test('an extension whose archive is missing says why, and does not count as installed', async () => {
	await clickInstall('torn');
	await until('the reason', async () => (await home.text('.notifications-toasts')).includes('open-vsx.org did not send the files. It answered with 404.'));
	assert.deepEqual(await kept(), []);
	await button('torn', 'install');
});

test('an archive that the store has not signed is only installed if somebody wants that', async () => {
	await clickInstall('forged');
	await until('the question', async () => (await home.text('.monaco-dialog-box')).includes('cannot verify the extension signature'));
	assert.deepEqual(await kept(), []);
	await home.clickInDialog("Install Anyway (Don't Verify Signature)");
	await (await button('forged', 'uninstall')).click();
	await until('its removal', async () => (await kept()).length === 0);
});

test('the archive comes with the installation, and goes when somebody removes the extension', async () => {
	await clickInstall('whole');
	const remove = await button('whole', 'uninstall');
	assert.equal((await kept()).length, 1);
	assert.match((await kept())[0], /\/by-whole\/vsextensions\/whole\/1\.0\.0\/vspackage$/);
	await remove.click();
	await until('its removal', async () => (await kept()).length === 0);
	assert.equal(askedFor('whole'), 1);
});

test('a large one says how much of it is here', async () => {
	await home.command('extension.open', 'by-large.large');
	await home.page.evaluate(() => {
		globalThis.labels = [];
		const look = () => { for (const one of document.querySelectorAll('.extension-editor .action-label.installing:not(.hide)')) if (one.textContent !== globalThis.labels.at(-1)) globalThis.labels.push(one.textContent); };
		new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
	});
	await clickInstall('large');
	await button('large', 'uninstall');
	const labels = await home.page.evaluate(() => globalThis.labels);
	assert.ok(labels.some(label => /^Installing \d+ of 12 MB$/.test(label)), labels.join('; '));
	// The files still have to be checked and unpacked then.
	assert.equal(labels.at(-1), 'Installing');
});
