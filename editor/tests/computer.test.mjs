// What an installed extension finds on its computer, which is the container of the project: here, its shell. On the real
// machine, with an extension that is made here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const asks = make('asks', { activationEvents: ['*'] }, `
	const { commands, env, window } = require('vscode');
	const { execFileSync, spawnSync } = require('child_process');
	exports.activate = () => {
		commands.registerCommand('asks.shell', () => ({ path: env.shell, variable: process.env.SHELL, says: execFileSync(env.shell, ['-c', 'echo $0 and $SHELL'], { encoding: 'utf8' }) }));
		// As those do that want the variables of a login.
		commands.registerCommand('asks.login', () => spawnSync(env.shell, ['-lc', 'echo $PATH'], { encoding: 'utf8' }).stdout);
		commands.registerCommand('asks.terminal', () => window.createTerminal({ name: 'made', shellPath: env.shell, shellArgs: ['-c', 'echo made with $0; sleep 1000'] }).show());
	};
`);

let home, store;
before(async () => {
	store = await desktopExtensions([asks]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
});
after(async () => {
	await home?.close();
	store?.close();
});

for (const [name, image, shell] of [['small', 'node:24-alpine', '/bin/sh'], ['large', 'node:24-bookworm-slim', '/bin/bash']]) {
	test(`the shell of an extension is ${shell} in ${image}, as in the terminal`, async () => {
		const window = await openProject(home, { '.cauldron': `dev:\n  image: ${image}\n` }, undefined, name);
		if (name === 'small') await store.install(window, asks);
		const found = await until('the extension', () => window.command('asks.shell').catch(() => undefined), 90_000);
		assert.deepEqual(found, { path: shell, variable: shell, says: `${shell} and ${shell}\n` });
		assert.match(await window.command('asks.login'), /\/usr\/bin/);
		await window.command('asks.terminal');
		await until('its terminal', async () => (await window.terminal()).includes(`made with ${shell}`), 30_000);
	});
}
