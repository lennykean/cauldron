// Several windows of the page in one browser. Build it first: npm run build:page
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

let first, second, third;
before(async () => { first = await openPage(); });
after(() => first?.close());

const TERMINAL = /terminal\s*running/;
const countTerminals = async window => (await window.trees()).match(/terminal\S*\s*running/g)?.length ?? 0;

test('a terminal that nobody uses is no reason to ask before the window closes', async () => {
	await first.command('cauldron.newTerminal');
	await until('the terminal', async () => TERMINAL.test(await first.trees()));
	assert.equal(await asksBeforeItCloses(first), false);
	await until('the engine to have removed it', first.emptyContainers);
});

test('a second window shows the same containers', async () => {
	await first.run('web');
	// It is in the list before it has started.
	await until('web to run', async () => /web\s*running/.test(await first.trees()), 60_000);
	second = await first.openWindow();
	assert.match(await second.trees(), /web\s*running/);
	await second.command('cauldron.openTerminal', 'web');
	await second.typeInTerminal('echo hello\r');
	await until('the answer', async () => /^hello$/m.test(await second.terminal()));
	await second.run('database');
	await bringToFront(first);
	await until('the container of the second window in the first', async () => /database\s*running/.test(await first.trees()));
});

test('only the window with the engine asks before it closes', async () => {
	assert.equal(await asksBeforeItCloses(first), true);
	assert.equal(await asksBeforeItCloses(second), false);
});

test('terminals go on without their window, and the next window has them', async () => {
	// If the panel was open the last time, this one begins with a terminal.
	third = await first.openWindow();
	await third.command('cauldron.newTerminal');
	await third.typeInTerminal('echo still here\r');
	await until('the answer', async () => /^still here$/m.test(await third.terminal()));
	const count = await countTerminals(third);
	await bringToFront(second);
	await second.command('cauldron.newTerminal');
	await until('another one, because the others are in use', async () => await countTerminals(second) === count + 1);
	await second.command('workbench.action.terminal.kill');
	await until('its end', async () => await countTerminals(second) === count);
	await third.page.close();

	third = await first.openWindow();
	await third.command('workbench.action.terminal.focus');
	await until('the same terminal', async () => {
		if (/^still here$/m.test(await third.terminal())) return true;
		await third.command('workbench.action.terminal.focusNext');
	});
	const before = await countTerminals(third);
	await third.typeInTerminal('exit\r');
	await until('its end', async () => await countTerminals(third) === before - 1);
	await third.page.close();
});

test('when the window with the engine closes, the other one goes on', async () => {
	await second.command('cauldron.show', { view: 'container', params: { container: 'web' } });
	await until('its view', async () => /Running for/.test(await textOf(second, 'container')));
	await until('the title of its tab', async () => {
		const tabs = await second.tabs();
		if (tabs.includes('web')) return true;
		throw new Error(`there are only ${tabs}`);
	});
	const tabs = await second.tabs();
	const before = await secondsOf(second);
	await first.page.close();
	await bringToFront(second);

	// What was open comes back with the new engine, and what nobody has stopped runs again. Only shells end.
	await until('the view to show a container that has just started', async () => await secondsOf(second) < before);
	await until('web to run again', async () => /web\s*running/.test(await second.trees()));
	assert.deepEqual(await second.tabs(), tabs);
	await until('the terminal to close', async () => await second.page.$('.terminal-wrapper') === null);

	const press = async name => (await until(`the button ${name}`, async () => (await second.webview('container')).$(`::-p-aria([name="${name}"][role="button"])`))).click();
	await press('Stop');
	await until('web to stop', async () => /web\s*stopped/.test(await second.trees()), 30_000);
	await press('Start');
	await until('web to run', async () => /web\s*running/.test(await second.trees()));
	await second.run('later');
	await until('a new container to run', async () => /later\s*running/.test(await second.trees()));
	assert.equal(await asksBeforeItCloses(second), true);
});

test('when the engine breaks, it starts again, and every window says why', async () => {
	third = await second.openWindow();
	await breakEngine(second, 'A test has broken it.');
	for (const window of [second, third]) {
		await bringToFront(window);
		await until('the reason', async () => (await window.text('.notifications-toasts')).includes('A test has broken it.'));
		await until('the containers to come back', async () => /later\s*running/.test(await window.trees()));
	}
	await third.run('last');
	await bringToFront(second);
	await until('a new container to run', async () => /last\s*running/.test(await second.trees()));
});

test('when it breaks again at once, every window says so, and one of them can start it again', async () => {
	// What comes back twice only for a moment stays off, because it could have broken the engine. Not in this test.
	await sleep(10_500);
	await breakEngine(second, 'Again.');
	const problems = () => Promise.all([second, third].map(window => window.text('#problem p:first-child')));
	await until('the problem', async () => (await problems()).every(text => text === 'Cauldron broke twice: Again.'));
	assert.equal(await second.page.evaluate(() => dispatchEvent(new Event('beforeunload', { cancelable: true }))), true, 'it does not ask before it closes');
	await bringToFront(third);
	await third.page.click('#problem button');
	for (const window of [third, second]) {
		await bringToFront(window);
		await window.ready();
		await until('the containers to come back', async () => /last\s*running/.test(await window.trees()));
	}
});

test('whoever loads the page often and quickly keeps everything, and what breaks it stays off with a reason', async () => {
	await sleep(10_500);
	const hasEngine = window => window.page.workers().some(worker => /\/assets\/worker-[^/]+\.js$/.test(worker.url()));
	const owner = () => until('a window with the engine', async () => [second, third].find(hasEngine));
	const runs = async () => {
		const window = await owner();
		await bringToFront(window);
		await until('the container to run', async () => /last\s*running/.test(await window.trees()));
	};
	for (let time = 0; time < 4; time++) {
		const window = await owner();
		// It asks first, because it has the containers.
		window.answer = dialog => dialog.accept();
		await bringToFront(window);
		await window.reload();
		await runs();
	}
	const window = await owner();
	await breakEngine(window, 'Once.');
	// Until then, the list is that of the engine before.
	await until('another engine', async () => (await window.text('.notifications-toasts')).includes('Once.'));
	await runs();
	await breakEngine(await owner(), 'Twice.');
	const problem = () => third.text('#problem p:first-child').catch(() => '');
	await until('the problem', async () => (await problem()).includes('broke'));
	await bringToFront(third);
	await third.page.click('#problem button');
	await third.ready();
	await third.command('cauldron.showContainers');
	await until('the reason', async () => /last.*stays off, because Cauldron broke twice/s.test(await textOf(third, 'containers')));
	assert.doesNotMatch(await third.trees(), /last\s*running/);
});

/** How long the container in the open view has been running. */
async function secondsOf(window) {
	const [, number, unit] = /Running for (\d+) (s|min)/.exec(await textOf(window, 'container')) ?? [];
	return unit ? number * { s: 1, min: 60 }[unit] : NaN;
}

/** A panic in one of the engine's tasks looks like this. */
async function breakEngine(window, message) {
	const engine = window.page.workers().find(worker => /\/assets\/worker-[^/]+\.js$/.test(worker.url()));
	await engine.evaluate(message => {
		// Chrome does not tell a worker about promises that code from a debugger rejects.
		const reason = new WebAssembly.RuntimeError(message);
		dispatchEvent(new PromiseRejectionEvent('unhandledrejection', { promise: Promise.resolve(), reason }));
	}, message);
}

const textOf = async (window, view) => (await window.webview(view)).evaluate(() => document.body.innerText);

/** Chrome does not draw tabs that nobody sees. */
const bringToFront = window => window.page.bringToFront();

/** Loads the page again. If Chrome asks before that, it stays as it is. */
async function asksBeforeItCloses(window) {
	let asked = false;
	window.answer = dialog => { asked = true; return dialog.dismiss(); };
	await bringToFront(window);
	await window.page.click('.part.sidebar'); // Chrome only asks if somebody has used the page.
	await window.page.evaluate(() => { globalThis.isSame = true; setTimeout(() => location.reload()); });
	await until('the question, or the page to load', async () => asked || !await window.page.evaluate(() => globalThis.isSame));
	await window.ready();
	return asked;
}
