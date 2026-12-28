// From an address to a prompt: a project in the same tab, and the way back.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

let home;
let shop;
before(async () => { home = await openPage(); });
after(() => home?.close());

/** The project in front, in its frame. */
async function shown(ms) {
	const frame = await until('the project', () => home.page.$('iframe.place.shown'), ms).then(element => element.contentFrame());
	const text = selector => frame.$$eval(selector, all => all.map(e => e.textContent.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd());
	return {
		text,
		files: () => text('.explorer-folders-view .monaco-list-row'),
		terminal: () => text('.terminal-wrapper.active .xterm-rows > div'),
		hasKeyboard: () => frame.evaluate(() => document.hasFocus() && document.activeElement.classList.contains('xterm-helper-textarea')),
	};
}
const address = () => new URL(home.page.url()).search;

test('an address of a repository leads to the project in the same tab', async () => {
	await home.start('cauldron.newProject', 'https://git.test/acme/shop');
	shop = await shown(60000);
	assert.match(await shop.files(), /README\.md/, 'its files are there from the first moment');
	assert.equal(address(), '?stand-ins&project=shop');
	assert.match(await home.page.title(), /^shop/);
	assert.match(await shop.text('.statusbar .left-items'), /shop/);
});

test('its terminal is there and has the keyboard, and is a shell in the project', async () => {
	await until('the keyboard', shop.hasKeyboard);
	await until('the prompt', async () => /[#$]$/m.test(await shop.terminal()), 60000);
	await sleep(250);
	await home.page.keyboard.type('pwd\r');
	await until('the folder', async () => (await shop.terminal()).split('\n').includes('/workspaces/shop'));
});

test('Back leads to where they came from, and Forward finds everything as it was', async () => {
	const before = await shop.terminal();
	await home.page.evaluate(() => history.back());
	await until('the page of Cauldron', async () => !(await home.page.$('iframe.place.shown')));
	assert.equal(address(), '?stand-ins');
	assert.match(await home.page.title(), /^Cauldron/);
	assert.ok((await home.trees()).includes('shop'));
	await home.page.evaluate(() => history.forward());
	shop = await shown(2000);
	assert.equal(await shop.terminal(), before);
	await until('the keyboard', shop.hasKeyboard);
});

test('a repository that is not there leaves people where they are', async () => {
	await home.page.evaluate(() => history.back());
	await until('the page of Cauldron', async () => !(await home.page.$('iframe.place.shown')));
	await home.start('cauldron.newProject', 'https://git.test/acme/missing');
	await until('the reason', async () => /missing|not found|repository/i.test(await home.text('.notifications-toasts .notification-list-item-message')), 30000);
	assert.equal(await home.page.$('iframe.place.shown'), null);
	assert.equal(address(), '?stand-ins');
});

test('a project with only hidden files opens as fast as an empty one', async () => {
	const make = async (name) => {
		await home.run(`${name}-dev`, {
			options: `--label cauldron.environment=${name} --label cauldron.environment.folder=/workspaces/${name} -v ${name}:/workspaces/${name}`,
			command: 'sleep 1000',
		});
		await until(`${name} to run`, async () => new RegExp(`${name}-dev\\s*running`).test(await home.trees()));
	};
	await make('empty');
	await make('gitonly');
	await home.exec('gitonly-dev', 'true');
	const entries = await home.page.evaluate(async () => {
		const { files } = globalThis.testEngine.cauldron;
		await files.createFolder({ volume: 'gitonly' }, '/.git');
		await files.write({ volume: 'gitonly' }, '/.git/HEAD', new TextEncoder().encode('ref: refs/heads/main\n'));
		return (await files.list({ volume: 'gitonly' }, '/')).map((entry) => entry.name);
	});
	assert.deepEqual(entries, ['.git']);
	const measure = async (name) => {
		const t0 = Date.now();
		await home.page.evaluate((name) => globalThis.cauldronTab.go({ environment: name }), name);
		await shown(60000);
		const elapsed = Date.now() - t0;
		await home.page.evaluate(() => history.back());
		await until('back at Cauldron', async () => !(await home.page.$('iframe.place.shown')));
		return elapsed;
	};
	const emptyMs = await measure('empty');
	const gitOnlyMs = await measure('gitonly');
	console.log(`empty: ${emptyMs} ms, gitonly: ${gitOnlyMs} ms`);
	// Hidden-only (.git) must not incur the 5 s Explorer-row wait.
	assert.ok(gitOnlyMs <= emptyMs + 3500, `git-only project took ${gitOnlyMs} ms vs empty ${emptyMs} ms`);
});

test('the first prompt accepts keys before the workbench has idle time', async () => {
	const opening = await openPage();
	try {
		// VS Code creates its AfterRestored contributions in an idle callback. Hold that turn until we have typed.
		await opening.page.evaluateOnNewDocument(() => {
			const schedule = window.requestIdleCallback.bind(window);
			const idle = Promise.withResolvers();
			window.requestIdleCallback = (work, options) => {
				if (!performance.getEntriesByName('code/willCreateWorkbenchContributions/3').length) return schedule(work, options);
				window.requestIdleCallback = schedule;
				window.giveIdleTime = idle.resolve;
				return schedule(() => idle.promise.then(() => schedule(work, options)), options);
			};
		});
		await opening.start('cauldron.newProject', 'https://git.test/acme/shop');
		const project = await until('the project', async () => (await opening.page.$('iframe.place.shown'))?.contentFrame(), 60_000);
		const line = () => project.$$eval('.terminal-wrapper.active .xterm-rows > div', rows =>
			rows.map(row => row.textContent.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd().split('\n').at(-1));
		await until('the first prompt', async () => /[#$]$/.test(await line()), 60_000);
		const keys = await project.evaluateHandle(() => {
			if (!window.giveIdleTime) throw new Error('The idle callback is not pending');
			const targets = [];
			addEventListener('keydown', event => {
				if (event.isTrusted) targets.push(event.target.classList.contains('xterm-helper-textarea') ? 'terminal' : event.target.tagName);
			}, true);
			return targets;
		});
		await opening.page.keyboard.type('echo starter');
		await project.evaluate(() => window.giveIdleTime());
		assert.deepEqual(await keys.jsonValue(), Array('echo starter'.length).fill('terminal'));
		await until('the whole command', async () => (await line()).endsWith('echo starter'));
	} finally {
		await opening.close();
	}
});
