// The interface of the page that people open, with the engine in it. Its machine and its images are stand-ins, see
// core/crates/stand-ins: they start at once, and always do the same. machine.test.mjs has the real ones.
// Build the page first: npm run build:page
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

let editor;
before(async () => { editor = await openPage({ prepare: page => page.evaluateOnNewDocument(watchPlaces) }); });
after(() => editor?.close());

/** Notes in each frame where everything that can be clicked was at first, and what has moved since then. */
function watchPlaces() {
	const places = new Map();
	globalThis.moved = [];
	new MutationObserver(() => {
		for (const element of document.querySelectorAll('button, a, [role=option]')) {
			const top = Math.round(element.getBoundingClientRect().top);
			const first = places.get(element) ?? top;
			places.set(element, first);
			if (first !== top) globalThis.moved.push(`${element.textContent}: from ${first} to ${top}`);
		}
	}).observe(document, { childList: true, subtree: true, characterData: true });
}

/** Sends a message from a view to its host. */
const send = (view, message) => view.evaluate(message => acquireVsCodeApi().postMessage(message), message);

/** Sends a request to the engine, as a view does it, and returns the answer. */
const ask = (view, path, body) => view.evaluate((path, body) => new Promise((resolve, reject) => {
	const id = 1e6 + Math.floor(Math.random() * 1e6); // the view counts its own requests from 1
	const decoder = new TextDecoder();
	let status, text = '';
	addEventListener('message', ({ data }) => {
		if (data.type !== 'engine' || data.message.id !== id) return;
		const { message } = data;
		if (message.type === 'response') status = message.status;
		else if (message.type === 'data') text += decoder.decode(message.data);
		else if (message.type === 'end') resolve({ status, text });
		else if (message.type === 'error') reject(new Error(message.message));
	});
	const request = body ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : { method: 'GET' };
	acquireVsCodeApi().postMessage({ type: 'engine', message: { type: 'request', id, path, ...request } });
}), path, body);

/** What Docker says about a container. */
async function inspect(container) {
	await editor.command('cauldron.showContainers');
	return JSON.parse((await ask(await editor.webview('containers'), `/containers/${container}/json`)).text);
}

const shows = (view, text) => until(text, () => view.evaluate(text => document.body.innerText.includes(text), text));

/** The titles of the tabs in each group, from left to right. */
const groups = () => editor.page.$$eval('.editor-group-container', all => all.map(group => [...group.querySelectorAll('.tab .label-name')].map(label => label.textContent)));

/** Commands about tabs go to this group. A new one is there a little before its first tab is. */
const activeGroup = () => editor.page.$$eval('.editor-group-container', all => all.findIndex(group => group.matches('.active') && group.querySelector('.tab.active')));

test('opens on the containers', async () => {
	await until('the empty Containers view', editor.emptyContainers);
	for (const text of ['alpine:3.20.5', 'cauldron/terminal', 'Built in', 'Volumes', 'Networks']) {
		await until(text, async () => (await editor.trees()).includes(text));
	}
	assert.ok(!(await editor.trees()).includes('cauldron/tools'), 'Support images stay out of the tree');
	const view = await editor.webview('containers');
	const images = JSON.parse((await ask(view, '/images/json')).text);
	assert.ok(images.some(image => image.RepoTags?.includes('cauldron/terminal:latest')), 'docker images still lists Cauldron own images');
	const kept = JSON.parse((await ask(view, '/cauldron/v1/kept')).text);
	assert.ok(kept.things.some(thing => thing.kind === 'image' && thing.names.includes('cauldron/terminal:latest')), 'Space still counts Cauldron own images');
	await shows(view, 'Get started');
	await shows(view, 'CPUs · ');
	assert.deepEqual(await view.evaluate(() => globalThis.moved), [], 'nothing comes late and pushes away what somebody is about to click');
	assert.deepEqual(await editor.tabs(), ['Containers']);
	await until('the title', async () => /^Cauldron: Containers$/.test(await editor.page.title()));
	assert.equal(await editor.text('.command-center'), 'Cauldron');
	assert.equal(await view.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgba(0, 0, 0, 0)');
	assert.equal(await editor.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'normal', 'Chrome puts white behind frames with another color scheme');
});

test('a view reaches the engine, and nothing else', async () => {
	const view = await editor.webview('containers');
	const { status, text } = await ask(view, '/version');
	assert.equal(status, 200);
	assert.match(JSON.parse(text).ApiVersion, /^1\./);

	// It has an origin of its own, and nothing that the page has stored is there.
	assert.match(await view.evaluate(() => origin), /^http:\/\/webview-[0-9a-v]+\.cauldron\.localhost:\d+$/);
	assert.equal(await view.evaluate(() => { try { return typeof top.document; } catch (error) { return error.name; } }), 'SecurityError');
	assert.deepEqual(await view.evaluate(async () => Array.fromAsync((await navigator.storage.getDirectory()).keys())), []);
	assert.equal(await view.evaluate(() => fetch('https://example.com').then(() => 'loaded', () => 'refused')), 'refused');
});

test('VS Code extensions cannot read what the page has stored', async () => {
	const frame = editor.page.frames().find(frame => frame.url().includes('webWorkerExtensionHostIframe'));
	assert.equal(await frame.evaluate(() => origin), 'null');
	assert.notEqual(await frame.evaluate(() => navigator.storage.getDirectory().then(() => 'opened', error => error.name)), 'opened');
	assert.equal(await frame.evaluate(() => crossOriginIsolated), true, 'TypeScript needs shared memory');
});

test('runs a container, and shows it in the list instead of the form', async () => {
	await editor.run('web');
	await until('the tabs', async () => (await editor.tabs()).join() === 'Containers');
	await shows(await editor.webview('containers'), 'running for');
	await editor.clickInTree('web');
	await shows(await editor.webview('container'), 'Processes');
	await editor.command('cauldron.showContainers');
	await editor.clickInTree('web');
	await until('the tab', async () => await editor.text('.tab.active .label-name') === 'web');
	assert.deepEqual(await editor.tabs(), ['Containers', 'web'], 'the same tab again');
});

test('a list that opens late leaves the keyboard to somebody who works elsewhere by then', async () => {
	await editor.command('cauldron.show', { view: 'run', params: { image: 'docker run --name later alpine:3.20.5 sleep 1000' } });
	const button = await until('the form', async () => (await editor.webview('run')).$('::-p-aria([name="Run"][role="button"])'));
	await editor.command('workbench.files.action.focusFilesExplorer');
	const isInExplorer = () => editor.page.evaluate(() => !!document.activeElement.closest('.explorer-folders-view'));
	await until('the explorer', isInExplorer);
	// A click with the mouse would move the focus. This is the end of something that began before.
	await button.evaluate(button => button.click());
	await until('the list', async () => await editor.text('.tab.active .label-name') === 'Containers');
	await until('the end of the form', async () => (await editor.tabs()).every(tab => !tab.startsWith('Run')));
	await shows(await editor.webview('containers'), 'later');
	assert.ok(await isInExplorer(), 'the explorer has the keyboard');
	await editor.command('workbench.view.extension.cauldron');
});

test('an app in a preview has its own origin, and a service worker', async () => {
	const preview = { view: 'preview', params: { address: 'http://localhost:8080/' } };
	await editor.command('cauldron.show', preview);
	await shows(await editor.webview('preview'), 'Nothing at localhost:8080');
	await editor.run('site', { options: '-p 8080:80' });
	await editor.command('workbench.action.closeActiveEditor');
	await editor.command('cauldron.show', preview);
	const app = editor.server.origin.replace('//', '//8080.');
	const frame = await until('the frame', () => editor.page.frames().find(frame => frame.url().startsWith(app)));
	// The stand-ins have no app to show, and the service worker is what says so. machine.test.mjs shows a real one.
	await until('the answer of its service worker', async () => await frame.evaluate(() => document.title) === 'Cauldron is starting');
	assert.equal(await frame.evaluate(() => origin), app);

	// VS Code speaks to the view in the same window that the app can reach.
	const view = await editor.webview('preview');
	const state = () => view.evaluate(() => acquireVsCodeApi().getState());
	const before = await state();
	await frame.evaluate(() => parent.postMessage({ type: 'show', view: 'image', params: { image: 'alpine:3.20.5' } }, '*'));
	await view.evaluate(() => new Promise(resolve => setTimeout(resolve, 500)));
	assert.deepEqual(await state(), before);
	assert.equal(await view.evaluate(() => document.body.dataset.view), 'preview');
	await editor.command('workbench.action.closeActiveEditor');
});

test('Simple Browser gets the service worker of a preview, and shows other sites without their cookies', async () => {
	// Its script says where the frame goes, long after its page was made.
	const inSimpleBrowser = address => until(address, async () => {
		for (const frame of editor.page.frames().filter(frame => frame.url().startsWith(address))) {
			if (await frame.parentFrame().$('.url-input')) return frame;
		}
	});
	const app = editor.server.origin.replace('//', '//8080.');
	await editor.command('simpleBrowser.show', app);
	const preview = await inSimpleBrowser(app);
	assert.equal(await preview.evaluate(() => globalThis.credentialless), false);
	const site = createServer((_, answer) => answer.setHeader('content-type', 'text/html').end('<h1>Another site</h1>')).listen(0, '127.0.0.1');
	await once(site, 'listening');
	const other = `http://127.0.0.1:${site.address().port}`;
	await editor.command('simpleBrowser.show', other);
	assert.equal(await (await inSimpleBrowser(other)).evaluate(() => globalThis.credentialless), true);
	site.close();
	await editor.command('workbench.action.closeActiveEditor');
});

test('what a container says stays text', async () => {
	await editor.command('cauldron.showContainers');
	const view = await editor.webview('containers');
	// VS Code knows both forms. The first could run any command, and the second loads a picture from anywhere.
	const markup = '[click](command:cauldron.showNetwork) ![picture](https://picture.invalid/)';
	const { status } = await ask(view, '/containers/create?name=loud', { Image: 'alpine:3.20.5', Cmd: [`\` ${markup}`] });
	assert.equal(status, 201);
	const tooltip = await editor.tooltipInTree('loud');
	assert.ok((await tooltip.evaluate(e => e.textContent)).includes(markup));
	assert.equal(await tooltip.$('a, img'), null);

	await editor.command('cauldron.start', 'loud');
	const message = await until('the error', () => editor.page.$('.notifications-toasts .notification-list-item-message'));
	assert.match(await message.evaluate(e => e.textContent), /^Cannot start loud: .*click.* not found/);
	assert.equal(await message.$('a'), null);
	await editor.command('notifications.clearAll');
});

test('a view can only open web pages in the browser', async () => {
	const view = await editor.webview('containers');
	await send(view, { type: 'do', action: 'browse', address: 'javascript:void(globalThis.isBroken = true)' });
	await until('the error', async () => (await editor.text('.notifications-toasts .notification-list-item-message')).includes('is not a web address'));
	assert.equal(await editor.page.evaluate(() => globalThis.isBroken), undefined);
	await editor.command('notifications.clearAll');
});

test('a view opens tabs and terminals', async () => {
	const view = await editor.webview('containers');
	await send(view, { type: 'do', action: 'open', view: 'image', params: { image: 'alpine:3.20.5' } });
	await until('the image', async () => (await editor.tabs()).includes('alpine:3.20.5'));
	assert.equal((await groups()).length, 1);
	await send(view, { type: 'do', action: 'open', view: 'preview', params: { address: 'http://localhost:8080/' }, beside: true });
	await until('a second group', async () => (await groups()).length === 2 && await activeGroup() === 1);
	await editor.command('workbench.action.closeActiveEditor');
	await until('its end', async () => (await groups()).length === 1);

	await send(view, { type: 'do', action: 'terminal', container: 'web' });
	await editor.typeInTerminal('echo from the container\r');
	await until('the output', async () => /^from the container$/m.test(await editor.terminal()));
	// This one would not understand `cauldron`, so a view types into Cauldron's own.
	await send(view, { type: 'do', action: 'type', command: 'cauldron ps' });
	await until('the command', async () => /# cauldron ps$/.test(await editor.terminal()));
	await until('its container', async () => /terminal\s*running/.test(await editor.trees()));
	await editor.command('workbench.action.terminal.kill');
	await until('its end', async () => !/terminal\s*running/.test(await editor.trees()));
});

test('`docker run -it` is in the terminal, as somebody would type it', async () => {
	// The programs of the stand-ins do not know `cauldron`. tests/story/image.ts sees that it opens the program itself.
	const options = '-it --name prompt alpine:3.20.5 sh';
	await editor.command('cauldron.show', { view: 'run', params: { image: `docker run ${options}` } });
	const form = await editor.webview('run');
	await (await form.waitForSelector('::-p-aria([name="Run"][role="button"])')).click();
	await until('the command', async () => (await editor.terminal()).replace(/\s+/g, ' ').includes(`run ${options}`));
	await until('no form', async () => !(await editor.tabs()).some(title => title.startsWith('Run')));
	await editor.command('workbench.action.terminal.kill');
});

test('the key and the plus sign open terminals without a question', async () => {
	const pressKey = async () => {
		await editor.page.keyboard.down('Control');
		await editor.page.keyboard.press('Backquote');
		await editor.page.keyboard.up('Control');
	};
	// Now and then, under load, it does not get it. Then the error says what has it instead.
	const hasKeyboard = async () => {
		const owner = await editor.page.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.className}`);
		assert.match(owner, /xterm-helper-textarea/);
		return true;
	};
	// Otherwise the key leads to a terminal that is still open.
	await editor.command('workbench.action.terminal.killAll');
	await editor.command('cauldron.show', { view: 'containers', params: {} });
	const view = await editor.webview('containers');
	// At the edge, where nothing is.
	const clickIntoView = () => view.click('body', { offset: { x: 3, y: 3 } });
	await clickIntoView();
	await pressKey();
	await until('the terminal to have the keyboard', hasKeyboard);
	await editor.typeInTerminal('echo first\r');
	await until('the output', async () => /^first$/m.test(await editor.terminal()));
	await clickIntoView();
	await until('the view to have the keyboard', () => view.evaluate(() => document.hasFocus()));
	await pressKey();
	await until('the terminal to have the keyboard again', hasKeyboard);

	await (await editor.page.$('.part.panel .action-label[aria-label^="New Terminal"]')).click();
	await until('the second one', async () => /terminal-2/.test(await editor.text('.terminal-tabs-entry')));
	assert.equal(await editor.page.$('.quick-input-widget:not([style*="display: none"])'), null);
	await editor.command('workbench.action.terminal.killAll');
	await until('their end', async () => !/terminal\S*\s*running/.test(await editor.trees()));
});

test('each new terminal is a container, and goes away with it', async () => {
	await editor.command('workbench.action.terminal.new');
	await editor.typeInTerminal('echo from the terminal\r');
	await until('the output', async () => /^from the terminal$/m.test(await editor.terminal()));
	await until('its container', async () => /terminal\s*running/.test(await editor.trees()));
	const { Config, HostConfig } = await inspect('cauldron-terminal');
	assert.equal(Config.Image, 'cauldron/terminal');
	assert.deepEqual(HostConfig.Binds, ['/var/run/docker.sock:/var/run/docker.sock', '/root:/root']);
	assert.ok(HostConfig.ConsoleSize.every(size => size > 5), `the first prompt fits: ${HostConfig.ConsoleSize}`);

	await editor.command('workbench.action.terminal.new');
	await until('another one', async () => /terminal-2\s*running/.test(await editor.trees()));
	await until('its name in the list', async () => /terminal-2/.test(await editor.text('.terminal-tabs-entry')));
	await editor.command('workbench.action.terminal.kill');
	await until('its end', async () => !(await editor.trees()).includes('terminal-2'));
	await editor.typeInTerminal('exit\r');
	await until('the end of the first', async () => !/terminal\s*running/.test(await editor.trees()));
});

test('a link opens in the browser as it is', async () => {
	const address = `${editor.server.origin.replace('//', '//8081.')}/search?q=a%20b&page=2`;
	await editor.command('cauldron.showContainers');
	await send(await editor.webview('containers'), { type: 'do', action: 'browse', address });
	const target = await editor.browser.waitForTarget(target => target.url() === address);
	await (await target.page()).close();
	await editor.page.bringToFront();
});

test('files of volumes can be changed', async () => {
	await editor.run('writer', { options: '-v Cache:/cache' });
	await editor.command('cauldron.openFiles', { volume: 'Cache' });
	await until('the folder in the explorer', async () => (await editor.text('.explorer-folders-view .label-name')).includes('Cache'));
	await editor.start('explorer.newFile');
	await until('the field for its name', () => editor.page.$('.explorer-folders-view .monaco-inputbox input'));
	await editor.page.keyboard.type('greeting.txt\n');
	const isOpen = async () => await editor.text('.tab.active .label-name') === 'greeting.txt';
	await until('the file', isOpen);
	await editor.page.keyboard.type('hello');
	await editor.save();
	await until('the file to be saved', async () => !await editor.page.$('.tab.active.dirty'));

	await editor.command('workbench.action.closeActiveEditor');
	await editor.command('cauldron.openFiles', { volume: 'Cache', path: '/greeting.txt' });
	await until('the file again', isOpen);
	await until('its text', async () => await editor.text('.view-lines') === 'hello');
	await editor.command('workbench.view.extension.cauldron');
});

test('files are found by their name and by their text', async () => {
	// Quick Open shows recent files without a search.
	await editor.command('workbench.action.closeActiveEditor');
	await editor.command('workbench.action.clearEditorHistoryWithoutConfirm');
	await editor.start('workbench.action.quickOpen', 'gretxt');
	await until('the file', async () => (await editor.text('.quick-input-list .label-name')).includes('greeting.txt'));
	await editor.page.keyboard.press('Escape');
	await editor.command('workbench.action.findInFiles', { query: 'hel+o', isRegex: true, triggerSearch: true });
	await until('one result', async () => /1 result in 1 file/.test(await editor.text('.search-view .message')));
	await editor.command('workbench.view.extension.cauldron');
});

test('a terminal has the volumes that are open, and begins in the first one', async () => {
	await editor.command('cauldron.newTerminal');
	await editor.typeInTerminal('pwd\r');
	await until('the folder', async () => /^\/volumes\/Cache$/m.test(await editor.terminal()));
	assert.ok((await inspect('cauldron-terminal')).HostConfig.Binds.includes('Cache:/volumes/Cache'));
	await editor.command('workbench.action.terminal.kill');
});

test('what a view asks for at once opens in that order', async () => {
	await editor.command('cauldron.showContainers');
	const view = await editor.webview('containers');
	// This is how an example starts.
	await Promise.all([
		{ action: 'files', volume: 'Cache' },
		{ action: 'files', volume: 'Cache', path: '/greeting.txt' },
		{ action: 'open', view: 'preview', params: { address: 'http://localhost:8080/' }, beside: true },
	].map(action => send(view, { type: 'do', ...action })));
	await until('the preview', async () => (await groups()).length === 2 && await activeGroup() === 1);
	const [first, second] = await groups();
	assert.ok(first.includes('greeting.txt'), `the file is with the view: ${first}`);
	assert.equal(second.length, 1, `only the preview is beside it: ${second}`);
	await editor.command('workbench.action.closeActiveEditor');
	await until('its end', async () => (await groups()).length === 1);
	await editor.command('workbench.view.extension.cauldron');
});

test('folders open without loading the page again', async () => {
	await editor.page.evaluate(() => { globalThis.isStillThere = true; });
	await editor.command('cauldron.openFolder', 'web', '/etc');
	await until('the folder in the explorer', async () => (await editor.text('.explorer-folders-view')).includes('web: /etc'));
	assert.equal(await editor.page.evaluate(() => globalThis.isStillThere), true);
});

test('the engine is there again after VS Code has restarted its extensions', async () => {
	await editor.command('workbench.action.restartExtensionHost');
	await editor.command('workbench.view.extension.cauldron');
	// VS Code starts the container tools for it, and then its page has to load again.
	await editor.command('cauldron.showContainers');
	await shows(await editor.webview('containers'), 'web');
	await editor.run('after-restart');
});

test('a tab whose page has not even begun when VS Code restarts its extensions comes back, too', async () => {
	await editor.page.evaluate(async () => {
		const { commands } = globalThis.editor;
		await commands.executeCommand('cauldron.show', { view: 'container', params: { container: 'after-restart' } });
		await commands.executeCommand('workbench.action.restartExtensionHost');
	});
	// Tests before this one can have left the pages of other containers.
	await until('its page', async () => {
		for (const frame of editor.page.frames()) {
			if (await frame.evaluate(() => document.body?.dataset.view === 'container' && document.body.innerText.includes('after-restart')).catch(() => false)) return true;
		}
		throw new Error(`the tabs are ${await editor.tabs()}`);
	}, 60_000);
	await editor.command('workbench.action.closeActiveEditor');
});

test('a view can remove something, after a question', async () => {
	await editor.command('cauldron.openFolder', 'after-restart', '/etc');
	await until('its folder', async () => (await editor.text('.explorer-folders-view')).includes('after-restart: /etc'));
	await editor.command('workbench.view.extension.cauldron');
	await editor.command('cauldron.showContainers');
	await send(await editor.webview('containers'), { type: 'do', action: 'remove', kind: 'container', id: 'after-restart' });
	await editor.clickInDialog('Remove');
	await until('no container', async () => !(await editor.trees()).includes('after-restart'));
	await editor.command('workbench.view.explorer');
	await until('only the other folders', async () => (await editor.text('.explorer-folders-view')).includes('web: /etc') && !(await editor.text('.explorer-folders-view')).includes('after-restart'));
	await editor.command('workbench.view.extension.cauldron');
});

test('after a reload, everything is there again', async () => {
	await editor.command('cauldron.show', { view: 'run', params: { image: 'nginx:alpine' } });
	const form = await editor.webview('run');
	const name = await form.waitForSelector('::-p-aria([name="Name"][role="textbox"])');
	// The command gives the keyboard to the view a moment after it has ended. What is typed in between goes elsewhere.
	await sleep(500);
	await name.type('mine');
	await until('the title', async () => (await editor.tabs()).includes('Run nginx:alpine'));
	await editor.command('cauldron.showContainers');
	// VS Code only writes every five seconds what it keeps.
	await sleep(5500);

	await editor.reload();
	await until('the containers', async () => (await editor.trees()).includes('web'));
	// VS Code only starts the page of a tab when somebody looks at it. The form is behind another one.
	assert.ok((await editor.tabs()).includes('Run nginx:alpine'));
	await editor.page.evaluate(() => [...document.querySelectorAll('.tab')].find(tab => tab.textContent.includes('Run nginx:alpine')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
	const again = await editor.webview('run');
	await until('what was in the form', async () => {
		const values = await again.evaluate(() => [...document.querySelectorAll('input')].map(({ value }) => value));
		if (!values.some(value => value.includes('mine'))) throw new Error(`The fields have ${JSON.stringify(values)}`);
		return true;
	});
	await until('one form', async () => (await editor.tabs()).filter(title => title.startsWith('Run')).length === 1);
});
