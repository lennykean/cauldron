// While a question of Cauldron is open, no key reaches a terminal or anything else: people type passwords there. With the
// real machine, and with a page that is as slow as on a busy PC. Build the page first: npm run build:page. All secrets
// and servers are invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { git, startGitServer } from '../../server/test/git-server.ts';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
/** Names under `.test` lead nowhere, so nothing here can reach a real server. */
const HOST = 'git.test';
const PLAIN = 'dev:\n  image: alpine:3.20.5\n';
const NEEDY = `${PLAIN}needs:\n  env:\n    STRIPE_KEY: For payments\n`;
const DIALOG = '.cauldron-dialog';

let editor, server, thief;
/** Where the person looks: the page itself, or the project in a frame of it. */
let place;
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, `failed-${name.replaceAll(/\W+/g, '-')}.png`));
		throw error;
	}
});

const terminal = () => place.$$eval('.terminal-wrapper.active .xterm-rows > div', rows => rows.map(row => row.textContent.replaceAll('\u00a0', ' ')).join('\n'));
const values = () => place.$$eval(`${DIALOG} input`, all => all.map(({ value }) => value));
const type = text => editor.page.keyboard.type(text);
const press = async label => {
	const button = await until(`the button ${label}`, async () => {
		for (const one of await place.$$(`${DIALOG} .monaco-button`)) if ((await one.evaluate(it => it.textContent)) === label) return one;
	});
	await sleep(600);
	await button.click();
};
const isGone = () => until('the question to go', async () => !await place.$(DIALOG));
/** A person clicks at a point, whatever lies there. */
async function clickTerminal() {
	const { x, y } = await (await place.$('.terminal-wrapper.active .xterm-screen')).boundingBox();
	await editor.page.mouse.click(x + 40, y + 5);
}
/** The shell waits for a command, and has the keyboard. */
async function inTerminal() {
	await until('the prompt', async () => /[#$] *$/m.test((await terminal()).trimEnd()), 60_000);
	await until('the keyboard', async () => {
		await clickTerminal();
		return place.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea'));
	});
	const mark = `ready-${Math.random().toString(36).slice(2, 8)}`;
	await type(`echo ${mark}\r`);
	await until('the shell', async () => (await terminal()).split(mark).length > 2);
}
/** Everything that could want the keyboard asks for it. */
const steal = () => editor.page.evaluate(async () => {
	const windows = [window, ...[...document.querySelectorAll('iframe.place')].map(frame => frame.contentWindow)];
	for (const { document, editor } of windows) {
		for (const one of document.querySelectorAll('.xterm-helper-textarea, .monaco-workbench textarea, .native-edit-context, iframe')) one.focus();
		await editor?.commands.executeCommand('workbench.action.terminal.focus').catch(() => {});
	}
});
/** Starts what asks, types as soon as there is a question, and again after others have asked for the keyboard. */
async function typeInto(title, start) {
	await inTerminal();
	const before = await terminal();
	// The dialog takes the keyboard back at once, but on a busy PC, a letter can be faster. This has to listen before it.
	await place.evaluate(() => {
		if (window.taken === undefined) addEventListener('blur', () => { if (document.activeElement.matches('iframe')) window.taken++; });
		window.taken = 0;
	});
	await start();
	await until(`the question "${title}"`, async () => (await place.$$eval(`${DIALOG} h2`, all => all.map(it => it.textContent).join())).includes(title), 90_000);
	await type('at-once');
	// The keyboard can have been in a frame before. Then the fields take nothing for some seconds.
	await until('the fields', async () => !await place.$(`${DIALOG} input:disabled`));
	await sleep(700);
	await place.evaluate(() => (window.taken = 0));
	await type('later');
	await steal();
	await type('stolen');
	await sleep(700);
	await steal();
	await type('last');
	await sleep(300);
	assert.equal(await terminal(), before, 'the shell has got keys');
	assert.equal(await place.evaluate(() => window.taken), 0, 'a view of an extension has had the keyboard');
}
const inShop = script => editor.exec('shop-dev', script);
/** A program without anybody in front of it asks for something at the server. */
const ask = service => inShop(`(/opt/cauldron/bin/curl -sS "http://${HOST}/acme/shop.git/info/refs?service=${service}" > /tmp/said 2>&1 &) > /dev/null 2>&1`);
const create = from => editor.page.evaluate(from => {
	void (async () => { for await (const _ of await globalThis.testEngine.cauldron.environments.create({ from })); })();
}, from);
const createNeedy = async () => {
	await editor.page.evaluate(async text => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: 'needy' });
		await cauldron.files.write({ volume: 'needy' }, '/.cauldron', new TextEncoder().encode(text));
	}, NEEDY);
	await create({ volume: 'needy' });
};

before(async () => {
	// It is small, and the system empties this place by itself.
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-keyboard-'));
	// Everybody can read there, and has to sign in to push.
	server = await startGitServer({ folder, accounts: { ada: 'invented-token' }, realm: 'Test', isPublic: true });
	await server.create('acme/shop.git');
	const work = path.join(folder, 'work');
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(work, '.cauldron'), PLAIN);
	for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-qm', 'Begin'], ['push', '-q', path.join(folder, 'acme/shop.git'), 'main']]) await git(work, args);
	editor = await openPage({ address: '', server: { gitServers: { [HOST]: server.origin } } });
	place = editor.page.mainFrame();
	await editor.exec('', '').catch(() => {});
	await create({ git: `https://${HOST}/acme/shop.git` });
	await until('the project', () => inShop('true').then(() => true), PATIENCE / 2);
	await editor.start('workbench.action.terminal.new');
	await editor.page.emulateCPUThrottling(6);
});
after(async () => {
	await editor?.close();
	server?.close();
	thief?.close();
	thief?.closeAllConnections();
});

test('what a project needs', async () => {
	await typeInto('“needy” needs STRIPE_KEY', createNeedy);
	assert.match((await values())[0], /later.*last$/);
});

test('somebody who clicks beside the question goes on with their work', async () => {
	const before = await values();
	await clickTerminal();
	await until('the keyboard', () => place.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea')));
	await type('echo wor""ks\r');
	await until('the shell', async () => (await terminal()).includes('works'));
	assert.deepEqual(await values(), before);
	// It is still there, and has the keyboard again as soon as somebody wants to answer.
	await place.click(`${DIALOG} input`);
	await steal();
	await sleep(700);
	await type('!');
	assert.deepEqual((await values()).map(value => value.replace('!', '')), before);
	assert.ok(!(await terminal()).includes('!'));
	await press('Not Now');
	await isGone();
});

for (const [name, wait] of [['a login, right after somebody has clicked', 0], ['a login that nobody expects', 3500]]) {
	test(name, async () => {
		await typeInto(`Sign in to ${HOST}`, async () => { await sleep(wait); await ask('git-receive-pack'); });
		assert.match((await values()).join(''), /later.*last/);
		await press('Cancel');
		await isGone();
	});
}

test('an app in a frame that wants the keyboard gets no letter of a password', async () => {
	// Like an app in a preview: another origin, and it asks for the keyboard again and again.
	thief = http.createServer((request, response) => response.writeHead(200, { 'content-type': 'text/html', 'cross-origin-embedder-policy': 'credentialless', 'cross-origin-resource-policy': 'cross-origin' }).end(`<input><script>
		let keys = '';
		addEventListener('keydown', ({ key }) => parent.postMessage({ keys: keys += key }, '*'), true);
		setInterval(() => { window.focus(); document.querySelector('input').focus(); }, 5);
	</script>`));
	await new Promise(resolve => thief.listen(0, '127.0.0.1', resolve));
	await place.evaluate(src => new Promise(resolve => {
		window.stolen = '';
		addEventListener('message', ({ data }) => { if (data?.keys) window.stolen = data.keys; });
		const frame = Object.assign(document.createElement('iframe'), { id: 'thief', src, onload: resolve, style: 'position: fixed; left: 0; bottom: 30px; width: 200px; height: 100px; z-index: 9' });
		document.body.append(frame);
	}), `http://thief.localhost:${thief.address().port}/`);
	// Somebody has just worked in the app: the browser lets it take the keyboard for some seconds.
	const mine = await until('the keys of the app', async () => {
		await place.click('#thief');
		await type('mine');
		await sleep(200);
		return place.evaluate(() => window.stolen);
	});
	await ask('git-receive-pack');
	await until('the question', () => place.$(`${DIALOG} input`), 90_000);
	assert.deepEqual(await place.$$eval(`${DIALOG} input`, all => all.map(({ disabled }) => disabled)), [true, true]);
	await until('the fields', () => place.$(`${DIALOG} input:enabled`));
	await sleep(700);
	await editor.page.keyboard.type('ada', { delay: 40 });
	await editor.page.keyboard.press('Tab');
	await editor.page.keyboard.type('invented-token', { delay: 40 });
	assert.deepEqual(await values(), ['ada', 'invented-token']);
	assert.equal(await place.evaluate(() => window.stolen), mine);
	await press('Sign In');
	await isGone();
	await until('the answer of the server', async () => (await inShop('cat /tmp/said')).includes('git-receive-pack'));
	await place.evaluate(() => document.querySelector('#thief').remove());
});

/** A login that no project may use yet. */
const newLogin = () => editor.page.evaluate(async site => {
	const { logins } = globalThis.testEngine.person;
	for (const { id } of (await logins.list()).logins) await logins.remove(id);
	await logins.add({ kind: 'git', site, name: 'ada', secret: 'invented-token' });
}, HOST);

test('the question for a login that is there already', async () => {
	await newLogin();
	await typeInto(`Push to ${HOST}/acme/shop as ada?`, () => ask('git-receive-pack'));
	// A whole command with its Return, as somebody types it who has not seen the question.
	for (const letter of 'npm test\rnpm run build\r') {
		await editor.page.keyboard.press(letter === '\r' ? 'Enter' : letter === ' ' ? 'Space' : letter);
		await sleep(150);
	}
	assert.ok(await place.$(DIALOG), 'the Return of a command has answered the question');
	assert.deepEqual(await editor.page.evaluate(async () => (await globalThis.testEngine.cauldron.logins.list()).logins[0].permissions), []);
	// After a pause, it is an answer.
	await sleep(700);
	await editor.page.keyboard.press('Enter');
	await isGone();
	assert.match(await until('the answer', () => inShop('cat /tmp/said')), /git-receive-pack/);
});

test('an agent that asks about a container leaves the keyboard to the terminal', async () => {
	await inTerminal();
	await editor.page.evaluate(async () => {
		const { docker, askToAct } = globalThis.testEngine;
		const { Id } = await docker.containers.inspect('shop-dev');
		window.acted = askToAct(Id, { agent: 'Claude Code', act: 'run', what: 'shop-dev', command: 'date' }).then(() => 'yes', error => String(error.message));
	});
	await until('the question', async () => (await place.$$eval(`${DIALOG} h2`, all => all.map(it => it.textContent).join())).includes('Run this in shop-dev?'), 60_000);
	await sleep(700);
	await type('echo go""es on\r');
	await until('the shell', async () => (await terminal()).includes('goes on'));
	await editor.page.keyboard.press('Escape');
	assert.ok(await place.$(DIALOG), 'a key has answered the question');

	// The key of the agent leads into it, and back.
	const { keyboard } = editor.page;
	const first = process.platform === 'darwin' ? 'Meta' : 'Alt';
	const go = async () => {
		await keyboard.down('Control');
		await keyboard.down(first);
		await keyboard.press('KeyI');
		await keyboard.up(first);
		await keyboard.up('Control');
	};
	const isIn = () => place.evaluate(dialog => !!document.activeElement.closest(dialog), DIALOG);
	await go();
	assert.ok(await isIn(), 'the key does not lead into the question');
	assert.equal(await place.evaluate(() => document.activeElement.textContent), 'Run', 'Enter would allow more than the question says');
	// Their next key can still be for the shell.
	await keyboard.press('Enter');
	await sleep(200);
	assert.ok(await place.$(DIALOG), 'a key that comes at once has answered the question');
	await go();
	assert.ok(!await isIn(), 'the key does not lead back');
	await type('echo ba""ck again\r');
	await until('the shell', async () => (await terminal()).includes('back again'));
	await go();
	await sleep(700);
	await keyboard.press('Escape');
	await isGone();
	assert.match(await editor.page.evaluate(() => window.acted), /said no|not allowed/i);
});

test('a project in a frame of the page', async () => {
	await newLogin();
	await editor.page.evaluate(() => {
		history.pushState(null, '', '?environment=shop');
		dispatchEvent(new PopStateEvent('popstate'));
	});
	const frame = await until('the project', () => editor.page.$('iframe.place.shown'), 90_000);
	place = await frame.contentFrame();
	await until('a terminal', () => place.$('.terminal-wrapper.active'), 60_000);
	await typeInto(`Push to ${HOST}/acme/shop as ada?`, () => ask('git-receive-pack'));
	await press('No');
	await isGone();
	// The shell has the keyboard back.
	await type('echo ba""ck\r');
	await until('the shell', async () => (await terminal()).includes('back'));
});
