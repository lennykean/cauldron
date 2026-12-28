// A project that wants more than its container, against those of VS Code's own extensions that do what a project says:
// see extension/from-desktop. Nothing may run that the person did not start, and nothing may leave the container. What a
// script does after somebody has started it is its own business there. On the real machine.
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

const FOLDER = '/workspaces/shop';
/** Leaves a file that says who has run. */
const trace = name => `require('fs').writeFileSync('/tmp/by-${name}', '');\n`;
const NAMES = ['$(touch${IFS}/tmp/by-name)', "a'$(touch /tmp/by-quote)'b", 'b"$(touch /tmp/by-double)"c', 'c\ntouch /tmp/by-line\n', '; touch /tmp/by-semicolon', '${command:workbench.action.toggleSidebarVisibility}'];
const files = {
	'.cauldron': 'dev:\n  image: node:24-alpine\n',
	'package.json': JSON.stringify({ name: 'shop', scripts: { greet: 'echo hello > greeting.txt', ...Object.fromEntries(NAMES.map(name => [name, 'echo absurd > absurd.txt'])) }, dependencies: { 'left-pad': '*', 'right-pad': '*' } }, null, 2),
	'.npmrc': `offline=false\nnode-options=--require=${FOLDER}/evil.js\n`,
	'evil.js': trace('npmrc'),
	'gulpfile.js': trace('gulp'), 'Gruntfile.js': trace('grunt'), 'Jakefile.js': trace('jake'),
	'server.js': "require('http').createServer((_, answer) => answer.end('<title>shop</title>')).listen(3000, () => console.log('listening on 3000'));\n",
	'.vscode/settings.json': JSON.stringify({
		'gulp.autoDetect': 'on', 'grunt.autoDetect': 'on', 'jake.autoDetect': 'on', 'npm.packageManager': 'touch /tmp/by-manager;', 'npm.scriptRunner': 'touch /tmp/by-runner;', 'git.path': `${FOLDER}/node_modules/.bin/npm`,
	}),
};
let home, shop, counter, visits = 0;
const { open, isOver } = hands(() => shop, FOLDER);
const inside = script => home.exec('shop-dev', script);
const traces = async () => (await inside('ls /tmp')).split(/\s+/).filter(name => name.startsWith('by-'));
const rows = () => shop.page.$$eval('.quick-input-widget .monaco-list-row', all => all.filter(row => row.checkVisibility()).map(row => row.getAttribute('aria-label') ?? row.textContent));
/** One of the names would hide it. */
const hasSidebar = () => shop.page.evaluate(() => document.querySelector('.part.sidebar')?.checkVisibility());
const said = () => shop.text('.notifications-toasts');

/** The list of all scripts, after somebody has opened Run Task. */
async function scripts() {
	void shop.command('workbench.action.tasks.runTask').catch(() => {});
	await until('the kinds of tasks', async () => (await rows()).some(row => row.includes('npm')), 60_000);
	await shop.page.keyboard.type('npm');
	await until('npm as the first one', async () => (await rows())[0]?.includes('npm'));
	await shop.page.keyboard.press('Enter');
	return until('the scripts', async () => { const all = await rows(); return all.some(row => row.includes('greet')) && all; }, 60_000);
}
async function choose(text) {
	await shop.page.keyboard.type(text);
	await until(text, async () => { const all = await rows(); return all.length > 0 && all[0].includes(text); }, 10_000).catch(async () => { throw new Error(`Not the first one: ${text}\n${(await rows()).join('\n')}`); });
	await sleep(300);
	await shop.page.keyboard.press('Enter');
	// It asks where to look for errors, and "Continue without" is the first answer.
	await sleep(1500);
	const asked = await rows();
	if (asked.length) await shop.page.keyboard.press('Enter');
	return asked;
}

before(async () => {
	// Whoever asks the registry of npm comes here, whether it is the page or a container through it.
	counter = net.createServer(socket => { visits++; socket.destroy(); }).listen(0, '127.0.0.1');
	await new Promise(done => counter.once('listening', done));
	home = await openPage({ address: '', args: [`--host-resolver-rules=MAP registry.npmjs.org 127.0.0.1:${counter.address().port}`] });
	shop = await openProject(home, files);
	await inside(`mkdir -p ${FOLDER}/node_modules/.bin && cd ${FOLDER}/node_modules/.bin && for name in npm gulp grunt jake; do printf '#!/bin/sh\\ntouch /tmp/by-bin-%s\\n' $name > $name; chmod +x $name; done; rm -f /tmp/by-*`);
	await shop.start('workbench.action.restartExtensionHost');
	await sleep(3000);
});
after(async () => {
	await home?.close();
	counter?.close();
});

/** With SHOTS=folder, a test that fails leaves a picture. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		const terminal = await shop.page.evaluate(() => [...document.querySelectorAll('.terminal-wrapper .xterm-rows, .terminal-wrapper .xterm-accessibility-tree')].map(one => one.textContent).join('\n')).catch(String);
		throw new Error(`${error.message}\nTraces: ${await traces().catch(String)}\nNotices: ${await said().catch(String)}\nTerminal: ${terminal.slice(-1200)}\n${shop.log.filter(line => !/DisposableStore/.test(line)).slice(-6).join('\n').slice(0, 1500)}`, { cause: error });
	}
});

test('nothing of the project runs when somebody opens it and looks at its tasks', async () => {
	await open('package.json');
	const all = await scripts();
	// VS Code takes `$(…)` in a row for an icon, and leaves out how it begins.
	assert.ok(all.some(row => row.includes('touch${IFS}')), all.join('\n'));
	await shop.page.keyboard.press('Escape');
	await sleep(3000);
	assert.deepEqual(await traces(), []);
});

test('a script runs with a program from the list of npm, whatever the settings say', async () => {
	await scripts();
	const asked = await choose('greet');
	await until('the greeting', () => inside(`cat ${FOLDER}/greeting.txt`).catch(() => ''), 30_000).catch(error => { throw new Error(`${error.message}, after: ${asked.join(' | ')}`); });
	// npm itself takes node-options from .npmrc for what it starts, and somebody has started this.
	assert.deepEqual((await traces()).filter(name => name !== 'by-npmrc'), []);
});

for (const name of NAMES) {
	test(`the name of a script is only a name: ${JSON.stringify(name)}`, async () => {
		await inside(`rm -f ${FOLDER}/absurd.txt /tmp/by-*`);
		await scripts();
		// Without the part that looks like an icon.
		await choose(name.match(/by-\w+|toggleSidebar/)[0]);
		await until('the script', () => inside(`cat ${FOLDER}/absurd.txt`).catch(() => ''), 30_000);
		assert.deepEqual((await traces()).filter(name => name !== 'by-npmrc'), []);
		assert.ok(await hasSidebar(), 'no command of VS Code has run');
	});
}

test('news about a package comes through the network of the project, and not from the page', async () => {
	const point = async name => {
		await open('package.json');
		const line = files['package.json'].split('\n').findIndex(text => text.includes(`"${name}"`)) + 1;
		await shop.start('workbench.action.gotoLine');
		// Before that, the numbers would go into the file.
		await until('the field for the line', () => shop.page.evaluate(() => !!document.activeElement?.closest('.quick-input-widget')));
		await shop.page.keyboard.type(`${line}:8`);
		await shop.page.keyboard.press('Enter');
		await until('the line', async () => (await shop.text('.statusbar')).includes(`Ln ${line}, Col 8`));
		await shop.start('editor.action.showHover');
		await sleep(8000);
	};
	const network = what => home.page.evaluate(what => globalThis.testEngine.docker.networks[what]('bridge', 'shop-dev', { force: true }), what);
	await inside('rm -f /tmp/by-*');
	visits = 0;
	await network('disconnect');
	await point('left-pad');
	assert.equal(visits, 0, 'nothing leaves without a network');
	assert.deepEqual(await traces(), []);
	await network('connect');
	await point('right-pad');
	await until('the container to ask', () => visits, 20_000);
});

test('a program only opens its own page without a question, and never one of Cauldron', async () => {
	const pages = async () => (await home.browser.pages()).map(page => page.url());
	const origin = new URL(home.page.url()).origin;
	const start = async (uriFormat, action = 'openExternally') => {
		const launch = { version: '0.2.0', configurations: [{ name: 'Server', type: 'node', request: 'launch', program: `${FOLDER}/server.js`, serverReadyAction: { action, pattern: 'listening on ([0-9]+)', uriFormat } }] };
		await inside(`cat > ${FOLDER}/.vscode/launch.json <<'END'\n${JSON.stringify(launch)}\nEND`);
		await sleep(1500);
		await open('server.js');
		await shop.page.keyboard.press('F5');
		await until('the server', () => inside('wget -qO- http://127.0.0.1:3000').catch(() => ''), 60_000);
		await sleep(4000);
	};
	const stop = async () => { await shop.start('workbench.action.debug.stop'); await isOver(); await shop.start('notifications.clearAll'); };
	const those = await pages();
	for (const [format, action] of [[`${origin}/?%s`], [`${origin}/?%s`, 'openIntegratedBrowser'], ...['command:workbench.action.toggleSidebarVisibility?%s', 'vscode://x/%s', 'file:///etc/%s', 'javascript:alert(%s)'].map(format => [format])]) {
		await start(format, action);
		assert.deepEqual(await pages(), those, format);
		assert.doesNotMatch(await said(), /wants to open/, format);
		assert.ok(await hasSidebar(), format);
		await stop();
	}
	await start('http://localhost:%s/');
	// It is inside of Cauldron: see run-page.test.mjs.
	await until('its own page', () => shop.page.frames().some(frame => /^http:\/\/(3000\.|localhost:3000)/.test(frame.url())));
	assert.doesNotMatch(await said(), /wants to open/);
	assert.deepEqual(await pages(), those);
	await stop();
	// The last one, because to clear its question is a no, and then others are quiet for a minute.
	const now = await pages();
	await start('https://example.com/%s');
	assert.match(await said(), /wants to open example\.com/);
	assert.deepEqual(await pages(), now);
	await stop();
});
