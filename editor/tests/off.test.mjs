// After a stop, nothing of a dev environment is left: no program, no terminal, no extension of the editor. And nothing
// brings it back but a start. Build it first: npm run build:page
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

let home, shop;
before(async () => {
	home = await openPage();
	await makeProject('shop');
	await writeFile('shop');
	shop = await home.openWindow('?stand-ins&project=shop');
	await until('its shell', () => hasPrompt(shop));
});
after(() => home?.close());

/** Runs in the page of `home`, with the client of the engine. */
async function engine(work, ...args) {
	await home.exec('none', 'true').catch(() => {}); // This connects it.
	return home.page.evaluate(`(${work})(globalThis.testEngine, ...${JSON.stringify(args)})`);
}
const makeProject = name => engine(async ({ cauldron }, name) => {
	for await (const event of await cauldron.environments.create({ name, from: { image: 'alpine:3.20.5' } })) if (event.type === 'end' && event.code) throw new Error(event.error);
}, name);
const writeFile = name => engine(async ({ cauldron }, name) => {
	const { volume } = (await cauldron.environments.list()).find(it => it.name === name);
	await cauldron.files.write({ volume }, '/README.md', new TextEncoder().encode('# Shop\n'));
}, name);
const project = name => engine(async ({ cauldron }, name) => (await cauldron.environments.list()).find(it => it.name === name), name);
const docker = (what, ...args) => engine(({ docker }, what, ...args) => docker.containers[what](...args), what, ...args);

const hasPrompt = async window => /[#$] *$/m.test(await window.terminal());
const explorer = window => window.text('.part.sidebar');
const isOff = window => until('the window to be off', async () => /Stopped\./.test(await explorer(window)));
const isOn = window => until('the files', async () => /README\.md/.test(await explorer(window)));
const pressStart = window => window.page.click('.part.sidebar .monaco-button');
/** How many of the frames are there in which VS Code runs extensions. */
const extensionHosts = window => window.page.frames().filter(frame => frame.url().includes('webWorkerExtensionHostIframe')).length;

async function staysOff() {
	await sleep(3000);
	const { state, off } = await project('shop');
	assert.equal(state, 'exited');
	assert.ok(off);
}

test('a stop ends everything, and the window only has the page of the project', async () => {
	await engine(({ cauldron }) => cauldron.environments.stop('shop').then(events => events.cancel()));
	await isOff(shop);
	assert.equal(await shop.page.$('.terminal-wrapper'), null, 'no terminal');
	assert.doesNotMatch(await explorer(shop), /README/);
	assert.deepEqual(await shop.tabs(), ['shop']);
	assert.equal(extensionHosts(shop), 1, 'only that of the new window');
	const page = await shop.webview('project');
	await until('since when', async () => /Off since \d\d:\d\d:\d\d/.test(await page.evaluate(() => document.body.innerText)));
});

test('a reload, a terminal and the address do not bring it back', async () => {
	await shop.command('workbench.action.terminal.new').catch(() => {});
	await staysOff();
	assert.equal(await shop.page.$('.terminal-wrapper'), null, 'no terminal');
	await shop.reload();
	await isOff(shop);
	await until('the keyboard on its page', () => shop.page.evaluate(() => document.activeElement.matches('iframe.webview')));
	const other = await home.openWindow('?stand-ins&project=shop');
	await isOff(other);
	await staysOff();
	await other.page.close();
	await shop.page.bringToFront();
});

test('start brings back its files, with a new shell', async () => {
	await pressStart(shop);
	await isOn(shop);
	await until('its shell', () => hasPrompt(shop));
	assert.doesNotMatch(await explorer(shop), /Stopped\./);
});

/** Changes the only file, and does not save it. */
async function typeIntoFile(text) {
	const row = await until('the file', async () => (await shop.page.$$('.explorer-folders-view .monaco-list-row')).at(-1));
	await row.click({ count: 2 });
	await until('its text', async () => (await shop.text('.view-lines')).includes('Shop'));
	await shop.page.click('.view-lines');
	await shop.page.keyboard.type(text);
	await until('it to be unsaved', () => shop.page.$('.tab.dirty'));
}

/** Presses Stop at the project, in the list of the first window. */
async function pressStopInList() {
	await home.page.bringToFront();
	await home.command('cauldron.showContainers');
	const list = await home.webview('containers');
	// The buttons of a row are only there while the pointer is on it.
	await (await until('the button', () => list.$('[aria-label="Stop shop"]:not([disabled])'))).evaluate(button => button.click());
	return {
		question: () => list.evaluate(() => document.querySelector('[role=alertdialog]')?.innerText ?? ''),
		press: async name => (await until(`the button ${name}`, () => list.$(`::-p-aria([name="${name}"][role="button"])`))).click(),
	};
}

test('a stop in the list says what ends and what is not saved, and can save it', async () => {
	// The shell of the stand-ins has its own `sleep`, which is no program.
	await engine(async ({ docker }) => { const { Id } = await docker.exec.create('shop-dev', { Cmd: ['sleep', '1000'], Tty: true, AttachStdin: true, AttachStdout: true }); await docker.exec.start(Id, { tty: true }); });
	await typeIntoFile('kept ');
	const { press, question } = await pressStopInList();
	const text = await until('the question', question);
	assert.equal(text.split('\n')[0], 'Stop shop');
	for (const part of ['Running', 'sleep 1000', 'Unsaved', 'README.md']) assert.ok(text.includes(part), `${part} in ${text}`);
	await press('Cancel');
	await until('it to go', async () => !await question());
	assert.equal((await project('shop')).state, 'running');

	await pressStopInList();
	await press('Save and Stop');
	await until('it to stop', async () => (await project('shop')).off);
	const saved = await engine(async ({ cauldron }) => new Response(await cauldron.files.read({ volume: 'shop' }, '/README.md')).text());
	assert.match(saved, /kept/);
	await shop.page.bringToFront();
	await isOff(shop);
	await pressStart(shop);
	await isOn(shop);
	assert.equal(await shop.page.$('.tab.dirty'), null, 'everything is saved');
});

test('nobody is asked if nothing ends', async () => {
	await until('its shell', () => hasPrompt(shop));
	const { question } = await pressStopInList();
	await until('it to stop', async () => (await project('shop')).off);
	assert.equal(await question(), '');
	await shop.page.bringToFront();
	await isOff(shop);
	await pressStart(shop);
	await isOn(shop);
});

test('text that is not saved comes back after docker stop', async () => {
	await typeIntoFile('lost?');
	await docker('stop', 'shop-dev', { timeout: 0 });
	await isOff(shop);
	await staysOff();
	await engine(({ cauldron }) => cauldron.environments.open('shop').then(events => events.cancel()));
	await isOn(shop);
	await until('the text that was not saved', async () => (await shop.text('.view-lines')).includes('lost?'));
	assert.ok(await shop.page.$('.tab.dirty'), 'it is still not saved');
});

test('a restart is not a stop', async () => {
	await shop.page.evaluate(() => { globalThis.isSame = true; });
	await docker('restart', 'shop-dev', { timeout: 0 });
	await sleep(3000);
	assert.equal(await shop.page.evaluate(() => globalThis.isSame), true);
	await until('a new shell', () => hasPrompt(shop));
});

test('what somebody has stopped with docker stays off with the next engine', async () => {
	await docker('kill', 'shop-dev');
	await isOff(shop);
	home.answer = dialog => dialog.accept();
	await home.page.bringToFront();
	await home.reload();
	await staysOff();
});

test('without its container, there are still its files, and a start makes another one', async () => {
	// The stand-ins forget all files with their engine.
	await writeFile('shop');
	await docker('remove', 'shop-dev', { force: true });
	await shop.page.bringToFront();
	await isOff(shop);
	const page = await shop.webview('project');
	await until('why', async () => /Container removed, files kept/.test(await page.evaluate(() => document.body.innerText)));
	await pressStart(shop);
	await isOn(shop);
});
