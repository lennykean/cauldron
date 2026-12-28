// What installs itself with a line in `.profile`, such as uv or rustup, is there for extensions: see extension/container-tools/login.ts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const pack = make('looks', { activationEvents: ['*'] }, `const { execFile } = require('child_process');
exports.activate = ({ environmentVariableCollection }) => {
	environmentVariableCollection.prepend('PATH', '/opt/of-extension/bin:');
	execFile('greet', (error, text) => require('vscode').window.showInformationMessage(error ? 'greet: ' + error.code : text));
};
`);
const tasks = { version: '2.0.0', tasks: [{ label: 'greet', type: 'shell', command: 'echo $PATH > /tmp/path; greet > /tmp/greeting' }] };
const withStage = stage => `dev:\n  image: alpine:3.20.5\n  environment:\n    STAGE: ${stage}\n`;
let home, shop, store;

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { '.cauldron': withStage('first'), '.vscode/tasks.json': JSON.stringify(tasks) });
});
after(async () => {
	await home?.close();
	store?.close();
});
const reads = text => until(text, async () => (await shop.text('.notifications-toasts')).includes(text), 60_000);
const write = (file, text) => home.page.evaluate((file, text) => globalThis.testEngine.cauldron.files.write({ volume: 'shop' }, `/${file}`, new TextEncoder().encode(text)), file, text);
const profile = text => home.exec('shop-dev', `printf '%s\\n' '${text}' > ~/.profile`);

test('extensions find what the login shell finds, from the next start of the window', async () => {
	await store.install(shop, pack);
	await reads('greet: ENOENT');
	await home.exec('shop-dev', `mkdir -p ~/.local/bin && printf '#!/bin/sh\\necho hello from $COLOR\\n' > ~/.local/bin/greet && chmod +x ~/.local/bin/greet`);
	// The terminal that opens with the window does not wait for the answer, and a task after it must not get what that one had.
	await profile('sleep 2; export PATH="$HOME/.local/bin:$PATH" COLOR=blue');
	const begin = Date.now();
	await home.exec('shop-dev', 'sh -i -l -c true 2>/dev/null');
	console.log(`A login shell takes ${Date.now() - begin} ms`);
	await shop.reload();
	await reads('hello from blue');
	await shop.start('workbench.action.tasks.runTask', 'greet');
	await until('the greeting of the task', async () => (await home.exec('shop-dev', 'cat /tmp/greeting 2>&1; true')).trim() === 'hello from blue', 30_000);
	// What an extension adds comes on top of that.
	assert.match(await home.exec('shop-dev', 'cat /tmp/path'), /^\/opt\/of-extension\/bin:.*\/root\/\.local\/bin:/);
});

let answers = 0;
/** What a variable is in the terminal that somebody sees. */
async function inTerminal(name) {
	const file = `/tmp/answer-${++answers}`;
	await shop.typeInTerminal(`echo $${name} > ${file}\n`);
	return (await until(name, () => home.exec('shop-dev', `cat ${file}`).catch(() => ''), 60_000).catch(async error => {
		throw new Error(`${error.message}. The terminal shows:\n${await shop.terminal()}`);
	})).trim();
}
async function openTerminal() {
	const terminals = () => shop.page.$$eval('.terminal-wrapper', all => all.length);
	const before = await terminals();
	await shop.start('workbench.action.terminal.new');
	await until('the new terminal', async () => await terminals() > before);
}

test('what somebody changes in the files of the shell counts in the next terminal', async () => {
	// This shell reads the file that ENV names, as bash reads ~/.bashrc.
	await profile('export ENV="$HOME/.shrc" COLOR=blue');
	await shop.reload();
	await reads('greet: ENOENT');
	await openTerminal();
	assert.equal(await inTerminal('COLOR'), 'blue');
	await home.exec('shop-dev', 'echo COLOR=green > ~/.shrc');
	await openTerminal();
	assert.equal(await inTerminal('COLOR'), 'green');
});

test('what somebody changes in the files of the project counts after a rebuild, in the shell that comes back and in a new one', async () => {
	const container = () => home.page.evaluate(() => globalThis.testEngine.docker.containers.inspect('shop-dev').then(({ Id, State }) => State.Running && Id, () => undefined));
	const before = await container();
	await write('.cauldron', withStage('second'));
	await home.page.evaluate(() => globalThis.testEngine.cauldron.environments.rebuild('shop').then(events => events.cancel()));
	await until('the new container', async () => { const now = await container(); return now && now !== before; }, 120_000);
	// What somebody types now is for the shell that comes back.
	assert.equal(await inTerminal('STAGE'), 'second', await shop.terminal());
	await openTerminal();
	assert.equal(await inTerminal('STAGE'), 'second');
});

test('if the shell ends or waits, the window says so and works all the same', async () => {
	await profile('exit 3');
	await shop.reload();
	await reads('Something in /etc/profile or ~/.profile may end it.');
	await reads('greet: ENOENT');
	await profile('sleep 1000');
	await shop.reload();
	await reads('Something in /etc/profile or ~/.profile may wait or ask.');
	await reads('greet: ENOENT');
});

test('devcontainer postCreateCommand gets login shell variables unless userEnvProbe is none', async () => {
	const writeTool = `mkdir -p ~/.local/bin && printf '#!/bin/sh\\necho probe:$COLOR\\n' > ~/.local/bin/tool && chmod +x ~/.local/bin/tool && printf 'export PATH="$HOME/.local/bin:$PATH" COLOR=gold\\n' > ~/.profile`;
	const createWith = async (volume, config) => {
		await home.exec('', '').catch(() => {});
		const end = await home.page.evaluate(async (volume, text) => {
			const { docker, cauldron } = globalThis.testEngine;
			await docker.volumes.create({ Name: volume });
			await cauldron.files.createFolder({ volume }, '/.devcontainer').catch(() => {});
			await cauldron.files.write({ volume }, '/.devcontainer/devcontainer.json', new TextEncoder().encode(text));
			let result = { code: -1, error: 'no end event' };
			for await (const event of await cauldron.environments.create({ from: { volume } })) {
				if (event.type === 'end') result = { code: event.code, error: event.error };
			}
			return result;
		}, volume, JSON.stringify(config));
		if (end.code !== 0) throw new Error(`${volume} failed (${end.code}): ${end.error}`);
	};
	await createWith('probe-yes', {
		image: 'alpine:3.20.5',
		onCreateCommand: writeTool,
		postCreateCommand: 'tool > /tmp/post-create',
	});
	await until('postCreateCommand output', async () => (await home.exec('probe-yes-dev', 'cat /tmp/post-create 2>&1; true')).trim() === 'probe:gold', 30_000);

	await createWith('probe-no', {
		image: 'alpine:3.20.5',
		userEnvProbe: 'none',
		onCreateCommand: writeTool,
		postCreateCommand: 'printf "%s" "${COLOR:-unset}" > /tmp/post-create-none',
	});
	await until('postCreateCommand with userEnvProbe none', async () => (await home.exec('probe-no-dev', 'cat /tmp/post-create-none 2>&1; true')).trim() === 'unset', 30_000);
});
