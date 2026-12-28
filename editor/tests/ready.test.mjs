// What an extension looks for and would build for many minutes is there already, and what it computes for long can be
// seen and ended: see extension/container-tools/ready/programs.ts and extension/container-tools/src/busy.ts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const looks = make('looks', { activationEvents: ['*'], __target: 'linux-arm64' }, `const { execFile, spawn } = require('child_process');
const { window } = require('vscode');
exports.activate = () => {
	execFile('sh', ['-c', 'which go gopls dlv && gopls version && dlv version'], (error, out) => window.showInformationMessage(out.replace(/\\s+/g, ' ') || String(error)));
	spawn('sh', ['-c', 'while :; do :; done', 'builds-something']).on('exit', (code, signal) => window.showInformationMessage('the build ended with ' + signal));
};
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([looks]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { '.cauldron': 'dev:\n  image: alpine:3.20.5\n' });
	// The programs only come for a container with Go. Nothing here needs a real one.
	await home.exec('shop-dev', 'mkdir -p /usr/local/bin && printf "#!/bin/sh\\n" > /usr/local/bin/go && chmod +x /usr/local/bin/go');
	await store.install(shop, looks);
});
after(async () => {
	await home?.close();
	store?.close();
});
const notes = () => shop.text('.notifications-toasts');

test('the first extension that starts finds gopls and dlv behind the programs of the container', async () => {
	await until('what it has found', async () => (await notes()).includes('Delve'), 60_000);
	const text = await notes();
	assert.match(text, /\/usr\/local\/bin\/go \/run\/cauldron\/bin\/gopls \/run\/cauldron\/bin\/dlv/);
	assert.match(text, /gopls v\d+\.\d+/);
});

test('what it computes for long stands in the status bar, and a click ends it', async () => {
	const item = '.statusbar-item[id$="cauldron.busy"]';
	await until('its program in the status bar', async () => (await shop.text('.statusbar')).includes('builds-something'), 60_000);
	await shop.page.click(item);
	await until('the list', async () => (await shop.text('.quick-input-widget')).includes('End sh -c'), 10_000);
	await shop.page.keyboard.press('Enter');
	await until('the end', async () => (await notes()).includes('the build ended with SIGTERM'), 30_000);
	await until('nothing in the status bar', async () => !(await shop.text('.statusbar')).includes('builds-something'), 30_000);
});
