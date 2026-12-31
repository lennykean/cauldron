// A window that works in a container: its files, its terminals and its name. With the stand-ins, as page.test.mjs.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const folder = '/workspaces/shop';

/** Runs a dev environment with a few files, and opens a second window that works in it. */
async function open(options) {
	const home = await openPage(options);
	try {
		const write = (file, content) => `echo '${content}' | tee ${folder}/${file}`;
		const files = [
			`mkdir -p ${folder}/src ${folder}/.vscode`,
			write('README.md', 'hello'),
			write('src/server.js', 'start();'),
			write('.vscode/settings.json', '{ \\"editor.tabSize\\": 7 }'),
		];
		await home.run('shop-dev', {
			options: `--label cauldron.environment=shop --label cauldron.environment.folder=${folder} -v shop:${folder}`,
			command: `sh -c "${files.join('; ')}; sleep 1000"`,
		});
		await until('it to run', async () => /shop-dev\s*running/.test(await home.trees()));
		return { home, shop: await home.openWindow('?stand-ins&project=shop') };
	} catch (error) {
		await home.close();
		throw error;
	}
}

let home, shop;
before(async () => { ({ home, shop } = await open()); });
after(() => home?.close());

const files = async window => (await window.text('.explorer-folders-view .label-name')).split('\n');
/** The names of all terminals, without their icons. If there is only one, it has no list. */
const terminals = async window => (await window.text('.terminal-tabs-entry, .single-terminal-tab')).split('\n').map(name => name.replace(/^\P{ASCII}?\s*/u, '')).filter(Boolean);
const openFile = (window, path) => window.page.evaluate(path => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(path)), path);

/** Opens the list next to the plus sign of the terminal. VS Code has its menus in a shadow root. */
async function openList(window) {
	// A new terminal draws the buttons again, perhaps between finding the arrow and the click.
	await until('the arrow', async () => {
		const arrow = await window.page.$('.part.panel .action-label[aria-label="Launch Profile..."]');
		return arrow?.click().then(() => true, () => false);
	});
	const entries = await until('the menu', async () => {
		const all = await window.page.$$('pierce/.monaco-menu .action-label:not(.separator)');
		// The list from before stays in the page, hidden, until the next one opens.
		return all.length > 0 && await all[0].isVisible() && all;
	});
	// VS Code leaves clicks alone for the first 100 ms, so that the click that opens a menu does not choose something.
	await sleep(200);
	return { entries, texts: await Promise.all(entries.map(entry => entry.evaluate(e => e.textContent))) };
}

/** A click on the arrow while the list is still closing would not open the next one. */
async function closeList(window) {
	await window.page.keyboard.press('Escape');
	await until('the list to close', async () => {
		const [entry] = await window.page.$$('pierce/.monaco-menu .action-label:not(.separator)');
		return !entry || !await entry.isVisible();
	});
	await sleep(200);
}

test('opens with the files of the project, and says where it is', async () => {
	await until('the files', async () => (await files(shop)).join() === '.vscode,src,README.md');
	// The name of the tab in front follows.
	assert.match(await shop.page.title(), /^shop(: |$)/);
	assert.match(await shop.text('.statusbar .left-items'), /shop/);
	assert.match(await home.text('.statusbar .left-items'), /Cauldron/);
	await until('the page of the project, and nothing else', async () => (await shop.tabs()).join() === 'shop');
});

test('the settings of the project count', async () => {
	await openFile(shop, `${folder}/src/server.js`);
	await until('its text', async () => (await shop.text('.view-lines')).includes('start();'));
	await until('the width of a tab', async () => /(Spaces|Tab Size): 7/.test(await shop.text('.statusbar')));
});

test('a terminal is open from the beginning: a shell in the folder of the project', async () => {
	await shop.typeInTerminal('pwd\r');
	await until('the folder', async () => (await shop.terminal()).split('\n').includes(folder));
	// VS Code draws the buttons again when the terminal changes, and the one from before cannot be clicked any more.
	await until('the button for a new terminal', async () => (await shop.page.$('.part.panel .action-label[aria-label^="New Terminal"]')).click().then(() => true, () => false));
	await until('the second one, without a question', async () => (await terminals(shop)).join() === 'shop-dev,shop-dev');
	assert.equal(await shop.page.$('.quick-input-widget:not([style*="display: none"])'), null);
	await shop.typeInTerminal('pwd\r');
	await until('the folder', async () => (await shop.terminal()).split('\n').includes(folder));
});

test('the arrow next to the plus sign has all containers that run now', async () => {
	// Chrome draws only the tab in front, and only there can somebody click.
	await home.page.bringToFront();
	await home.run('web');
	await until('it to run', async () => /web\s*running/.test(await home.trees()));
	await shop.page.bringToFront();
	const list = await until('web in the list', async () => {
		const list = await openList(shop);
		if (list.texts.includes('web')) return list;
		await closeList(shop);
	});
	assert.deepEqual(list.texts.filter(text => /^(shop|web|Cauldron)/.test(text)), ['shop-dev', 'web', 'Cauldron']);
	await list.entries[list.texts.indexOf('web')].click();
	await until('its terminal', async () => (await terminals(shop)).includes('web'));
	await shop.typeInTerminal('echo from web\r');
	await until('the output', async () => /^from web$/m.test(await shop.terminal()));

	await home.command('cauldron.stop', 'web');
	await until('the list without it', async () => {
		const { texts } = await openList(shop);
		await closeList(shop);
		return !texts.includes('web');
	});
});

test('what the editor saves is in the container', async () => {
	await openFile(shop, `${folder}/README.md`);
	await until('its text', async () => (await shop.text('.view-lines')).includes('hello'));
	await shop.page.click('.view-lines');
	await shop.goToEnd();
	await shop.page.keyboard.type('more');
	await shop.save();
	await until('the file to be saved', async () => !await shop.page.$('.tab.active.dirty'));
	await shop.command('workbench.action.terminal.killAll');
	await shop.command('workbench.action.terminal.new');
	await shop.typeInTerminal(`cat ${folder}/README.md\r`);
	await until('the text', async () => /^more/m.test(await shop.terminal()));
});

test('files are found by their name and by their text', async () => {
	await shop.start('workbench.action.quickOpen', 'srvr');
	await until('the file', async () => (await shop.text('.quick-input-list .label-name')).includes('server.js'));
	await shop.page.keyboard.press('Escape');
	await shop.command('workbench.action.findInFiles', { query: 'sta?rt', isRegex: true, triggerSearch: true });
	await until('one result', async () => /1 result in 1 file/.test(await shop.text('.search-view .message')));
	await shop.command('workbench.view.explorer');
});

test('the list of terminals stays open while containers come and go', async () => {
	// This connects the test with the engine.
	await home.exec('web', 'true').catch(() => {});
	await shop.page.bringToFront();
	const { entries, texts } = await openList(shop);
	await home.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		const { Id } = await docker.containers.create({ name: 'late', Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'] });
		await docker.containers.start(Id);
	});
	// Long enough for the other window to hear of it.
	await sleep(5000);
	assert.ok(await entries[0].isVisible(), 'the list is still open');
	const before = (await terminals(shop)).length;
	await entries[texts.indexOf('shop-dev')].click();
	await until('one more terminal', async () => (await terminals(shop)).length > before);
	// VS Code collects such changes for a moment before it draws the list again.
	await until('the next list to have it', async () => {
		const { texts } = await openList(shop);
		await closeList(shop);
		return texts.includes('late');
	});
	await home.page.evaluate(() => globalThis.testEngine.docker.containers.remove('late', { force: true }));
});

test('any container can be opened, and one that has stopped has a button for it', async () => {
	await until('it to have stopped', async () => /web\s*stopped/.test(await home.trees()));
	const web = await home.openWindow('?stand-ins&container=web');
	await until('why there are no files', async () => (await web.text('.part.sidebar')).includes('Stopped.'));
	assert.match(await home.trees(), /web\s*stopped/);
	await web.page.click('.part.sidebar .monaco-button');
	await until('it to run', async () => /web\s*running/.test(await home.trees()));
	await until('its files', () => web.page.$('.explorer-folders-view .monaco-list-row'));
	assert.match(await web.page.title(), /^web(: |$)/);
	await web.page.close();
});

test('a window without its container says so, and shows the others', async () => {
	const lost = await home.openWindow('?stand-ins&project=nothing');
	await until('the reason', async () => (await lost.text('.notifications-toasts')).includes('There is no environment with the name nothing'));
	await until('the containers', async () => (await lost.trees()).includes('shop-dev'));
	await lost.page.close();
});

test('in Chrome on Windows, the files are still those of Linux', async () => {
	await home.close();
	home = undefined;
	({ home, shop } = await open({ args: ['--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'] }));
	await until('the files', async () => (await files(shop)).includes('README.md'));
	await openFile(shop, `${folder}/README.md`);
	await until('its text', async () => (await shop.text('.view-lines')).includes('hello'));
	await home.browser.defaultBrowserContext().overridePermissions(home.server.origin, ['clipboard-read', 'clipboard-write']);
	await shop.command('workbench.action.files.copyPathOfActiveFile');
	assert.equal(await shop.page.evaluate(() => navigator.clipboard.readText()), `${folder}/README.md`);
});
