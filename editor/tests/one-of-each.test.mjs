// VS Code's own extensions for npm and others are in the worker of ours: see extension/from-desktop. When an installed
// extension asks for them, VS Code's run next to it. Nobody may see each task twice then. On the real machine.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const KINDS = ['npm', 'gulp', 'grunt', 'jake'];
/** The first one tells what all of them find. The other one asks for them. */
const packs = {
	counts: make('counts', { activationEvents: ['*'] }, `
		const { commands, extensions, tasks } = require('vscode');
		exports.activate = () => {
			commands.registerCommand('counts.tasks', async () => (await tasks.fetchTasks()).filter(({ source }) => ${JSON.stringify(KINDS)}.includes(source)).map(({ source, name }) => source + ' ' + name).sort());
			commands.registerCommand('counts.neighbours', () => extensions.all.map(({ id }) => id.toLowerCase()).filter(id => id.startsWith('vscode.')).sort());
		};`),
	asks: make('asks', { activationEvents: ['*'] }, `
		const { extensions } = require('vscode');
		exports.activate = () => { for (const kind of ${JSON.stringify(KINDS)}) extensions.getExtension('vscode.' + kind); };`),
};
/** What each program says about its file, without the program. */
const programs = { gulp: 'jam', grunt: 'Available tasks\n           jam  Makes jam.\n', jake: 'jake jam   # Makes jam' };
const EXPECTED = ['grunt jam', 'gulp jam', 'jake jam', 'npm greet', 'npm install'];
let home, shop, store;

const tasks = () => shop.command('counts.tasks');
/** The names of the tasks have the folder behind them in some versions. */
const found = async () => (await tasks()).map(name => name.split(' - ')[0]);

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, {
		'.cauldron': 'dev:\n  image: node:24-alpine\n',
		'package.json': JSON.stringify({ name: 'shop', scripts: { greet: 'echo hello' } }),
		'gulpfile.js': '', 'Gruntfile.js': '', 'Jakefile.js': '',
		...Object.fromEntries(Object.entries(programs).map(([name, says]) => [`node_modules/.bin/${name}`, `#!/bin/sh\ncat <<'END'\n${says}\nEND\n`])),
	});
	await home.exec('shop-dev', 'chmod +x /workspaces/shop/node_modules/.bin/*');
	// Only the person can switch these on.
	await shop.command('workbench.action.openSettingsJson');
	await until('settings.json', async () => (await shop.text('.monaco-modal-editor-block')).includes('settings.json'));
	await shop.selectAll();
	await shop.page.keyboard.type('{ "gulp.autoDetect": "on", "grunt.autoDetect": "on", "jake.autoDetect": "on"', { delay: 5 });
	await shop.save();
	await sleep(500);
	await shop.command('workbench.action.closeModalEditor');
	await store.install(shop, packs.counts);
});
after(async () => {
	await home?.close();
	store?.close();
});

test('each task is there once with ours, and once with those of VS Code next to an installed extension', async () => {
	await until('the command', () => tasks().catch(() => undefined), 60_000);
	await until('all kinds of tasks', async () => (await found()).length >= EXPECTED.length, 60_000).catch(() => {});
	assert.deepEqual(await found(), EXPECTED);
	assert.deepEqual(await shop.command('counts.neighbours'), []);

	await store.install(shop, packs.asks);
	await until('the question', async () => (await shop.text('.notifications-toasts')).includes('can work together with'), 60_000);
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === 'Restart Extensions').click());
	await until('those of VS Code', async () => (await shop.command('counts.neighbours').catch(() => [])).length >= KINDS.length, 60_000);
	await until('all kinds of tasks', async () => (await found()).length >= EXPECTED.length, 60_000).catch(() => {});
	assert.deepEqual(await found(), EXPECTED);
});
