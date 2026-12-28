// Tabs with two versions of Cauldron in one browser, as after an update. Only one of them can have the engine. Build the
// page first: npm run build:page
//
// The other version is this one with other names for its files. With OLD_PAGE=FOLDER, it is a page that was built from an
// older commit, both run on the real machine, and what that commit cannot do yet is left out.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { linkFolder } from '../scripts/files.mjs';
import { distDir, workDir } from '../scripts/paths.mjs';
import { openPage, sleep, until } from './harness.mjs';

const { OLD_PAGE } = process.env;
const address = OLD_PAGE ? '' : '?stand-ins';
const work = fs.mkdtempSync(path.join(workDir, 'tmp-versions-'));
const [served, ours, other, sameWorker] = ['served', 'ours', 'other', 'same-worker'].map(name => path.join(work, name));
linkFolder(path.join(distDir, 'web'), ours);
const names = OLD_PAGE ? [] : fs.readdirSync(path.join(ours, 'assets')).filter(name => /^(windows|index)-.*\.js$/.test(name));
linkFolder(OLD_PAGE ?? ours, other, {
	change(name, source) {
		if (!names.length || !/^(index\.html|assets\/.*\.js)$/.test(name)) return undefined;
		const text = fs.readFileSync(source, 'utf8').replace(/(<meta name="build" content=")\w{4}/, '$1beef');
		return names.reduce((text, script) => text.replaceAll(script, renamed(script)), text);
	},
});
for (const name of names) fs.renameSync(path.join(other, 'assets', name), path.join(other, 'assets', renamed(name)));
// Another build whose windows-*.js file has the exact same name and content, differing only in build number and index script.
const indexNames = OLD_PAGE ? [] : fs.readdirSync(path.join(ours, 'assets')).filter(name => /^index-.*\.js$/.test(name));
linkFolder(OLD_PAGE ?? ours, sameWorker, {
	change(name, source) {
		if (!indexNames.length || !/^(index\.html|assets\/.*\.js)$/.test(name)) return undefined;
		const text = fs.readFileSync(source, 'utf8').replace(/(<meta name="build" content=")\w{4}/, '$1cafe');
		return indexNames.reduce((text, script) => text.replaceAll(script, renamed(script, 'SAME')), text);
	},
});
for (const name of indexNames) fs.renameSync(path.join(sameWorker, 'assets', name), path.join(sameWorker, 'assets', renamed(name, 'SAME')));
/** Another hash of the same length. */
function renamed(script, suffix = 'OTHR') {
	return script.replace(/.{4}\.js$/, `${suffix}.js`);
}

let first;
/** What the server has now. */
let current;
function serve(version) {
	if (current) fs.renameSync(served, current);
	fs.renameSync(version, served);
	current = version;
}

const SENTENCE = 'Cauldron is open in an older tab. Close that tab.';
const said = page => page.evaluate(() => document.querySelector('#elsewhere[open]')?.innerText ?? '').catch(() => '');
const updateNotice = page => page.evaluate(() => {
	const el = document.querySelector('.update-notice');
	if (!el) return null;
	const parts = [...el.children].map(child => ({ tag: child.tagName, text: child.textContent ?? '' }));
	return { parts, text: el.textContent ?? '' };
}).catch(() => null);
const says = (page, text) => until(`"${text}"`, async () => (await said(page)).includes(text), 20_000);
const isQuiet = (page, ms = 20_000) => until('nothing about another tab', async () => await said(page) === '', ms);
/** Each version has a worker for its windows. */
const scripts = page => page.evaluate(() => [...document.scripts].map(({ src }) => src.split('/').at(-1)).filter(Boolean));
const scriptIn = version => /assets\/(index-[^"]+\.js)/.exec(fs.readFileSync(path.join(version === current ? served : version, 'index.html'), 'utf8'))[1];
const has = async (page, version) => assert.ok((await scripts(page)).includes(scriptIn(version)), `it runs ${await scripts(page)}`);
/** What the side bar and the views show. The first versions leave the side bar closed that a later one has closed. */
const shown = async page => {
	const texts = page.frames().map(frame => frame.evaluate(() => [...document.querySelectorAll('.part.sidebar .pane, body[data-view]')].map(part => part.innerText).join('\n')).catch(() => ''));
	return (await Promise.all(texts)).join('\n');
};
/** The engine answers. The first versions did not start a container again after they had moved. */
const COUNTER = OLD_PAGE ? /counter/ : /counter\s*running/;
const showsCounter = page => until('the container', async () => COUNTER.test(await shown(page)), 60_000).catch(async error => {
	throw new Error(`${error.message}. The page shows "${await shown(page)}"`);
});

/** Another tab, which does not have to work. */
async function open(where = address) {
	const page = await first.browser.newPage();
	page.on('dialog', dialog => dialog.accept());
	await page.goto(`${first.server.origin}/${where}`);
	return page;
}
async function begin(version) {
	serve(version);
	// Going back takes the page from the browser's copies then, as for a tab from the last time. Otherwise the whole page is
	// still in the memory of the browser, and VS Code loads it again by itself.
	first = await openPage({ folder: served, address, args: ['--disable-features=BackForwardCache'] });
	await first.run('counter', { options: '-d --restart unless-stopped' });
	await until('the container to run', async () => /counter\s*running/.test(await first.trees()), 60_000);
}
beforeEach(() => { first = undefined; });
afterEach(() => first?.close());
after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

test('a project from another build leaves the current editor and engine usable', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	const { page, browser } = first;
	await first.run('shop-dev', { options: '-d --label cauldron.environment=shop --label cauldron.environment.folder=/workspaces/shop -v shop:/workspaces/shop' });
	await until('shop to run', async () => /shop-dev\s*running/.test(await first.trees()));
	await first.command('workbench.action.files.newUntitledFile');
	const lines = '.editor-instance .view-lines';
	await page.waitForSelector(lines);
	await page.click(lines);
	await page.keyboard.type('draft');
	const openShop = () => page.evaluate(() => globalThis.cauldronTab.go({ environment: 'shop' }));
	serve(ours);
	await openShop();
	const notice = '.place-notice';
	await until('a reason to reload before opening shop', async () => /shop.*reload Cauldron/.test(await first.text(notice)), 10_000);
	assert.equal(await page.$('iframe.place.shown'), null);
	assert.equal(browser.targets().filter(target => target.type() === 'shared_worker').length, 1);
	await page.click(`${notice} ::-p-aria([name="Cancel"][role="button"])`);
	assert.equal(await page.$(notice), null);
	assert.equal(await page.$('iframe.place'), null);
	await has(page, other);
	await page.click(lines);
	await first.goToEnd();
	await page.keyboard.type('2');
	await until('the draft to remain editable', async () => (await first.text(lines)).includes('draft2'));
	assert.equal((await first.exec('counter', 'echo alive')).trim(), 'alive');

	serve(other);
	await openShop();
	await until('the same project on the original build', () => page.$('iframe.place.shown'), 60_000);
	assert.equal(new URL(page.url()).searchParams.get('project'), 'shop');
});

test('a new tab says that an older one is open, and goes on when somebody closes it', async () => {
	await begin(other);
	serve(ours);
	const page = await open();
	await has(page, ours);
	await says(page, SENTENCE);
	await page.bringToFront();
	for (let time = 0; time < 3; time++) await page.keyboard.press('Escape');
	await sleep(3000);
	assert.match(await said(page), /older tab/, 'it stays');
	await first.page.close();
	await isQuiet(page);
	await showsCounter(page);
});

test('a tab that the browser brings back has the version of the server', async () => {
	await begin(ours);
	const { page } = first;
	await page.goto('about:blank');
	serve(other);
	await page.goBack();
	await until('the other version', async () => (await scripts(page)).includes(scriptIn(other)), 20_000);
	await showsCounter(page);
	assert.equal(await said(page), '');
	const workers = first.browser.targets().filter(target => target.type() === 'shared_worker');
	assert.equal(workers.length, 1, 'nothing of the version before has started again');
});

test('a tab that the browser brings back is not loaded twice if the server has nothing else, or is off', async () => {
	await begin(ours);
	const { page, server } = first;
	const comesBack = async () => {
		await page.goto('about:blank');
		await page.goBack();
		await showsCounter(page);
		assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation')[0].type), 'back_forward');
		assert.equal(await said(page), '');
	};
	await comesBack();
	await page.goto('about:blank');
	await server.close();
	const { browser, profile } = first;
	first.close = async () => {
		await browser.close();
		fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	};
	await page.goBack();
	// What the server would have to answer is missing, as before. The page itself is there, and nothing takes it away.
	await sleep(13_000);
	assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation')[0].type), 'back_forward', `the page is ${await page.evaluate(() => `${location} ${document.body.innerText.slice(0, 300)}`)}`);
	await has(page, ours);
});

test('nobody hears of another version while the engine starts, moves or is saved', async () => {
	await begin(ours);
	const second = await open();
	await showsCounter(second);
	await second.evaluate(() => {
		globalThis.heard = [];
		new MutationObserver(() => document.getElementById('elsewhere') && globalThis.heard.push('elsewhere')).observe(document.body, { childList: true });
	});
	// It moves to the other tab and back.
	for (let time = 0; time < 3; time++) {
		await first.reload();
		await sleep(1500);
	}
	await showsCounter(second);
	const third = await open('everything.html');
	await sleep(2000);
	await first.page.close();
	assert.deepEqual(await second.evaluate(() => globalThis.heard), []);
	await second.close();
	const fourth = await open();
	await sleep(4000);
	assert.equal(await said(fourth), '', 'the page that saves everything is no other version');
	await third.close();
	await showsCounter(fourth);
});

test('an old tab whose engine is gone says that there is a newer version, and one click brings it', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	serve(ours);
	const newer = await open();
	await says(newer, SENTENCE);
	serve(other);
	const older = await open();
	await showsCounter(older);
	serve(ours);
	await first.page.close();
	await showsCounter(newer);
	await says(older, 'Cauldron has a newer version.');
	await older.bringToFront();
	await older.click('#elsewhere button');
	await until('the new version', async () => (await scripts(older)).includes(scriptIn(ours)), 20_000);
	await showsCounter(older);
	assert.equal(await said(older), '');
});

test('two versions with the same shared worker file do not share an engine', { skip: !!OLD_PAGE }, async () => {
	await begin(sameWorker);
	serve(ours);
	const page = await open();
	await has(page, ours);
	await says(page, SENTENCE);
	const workers = first.browser.targets().filter(target => target.type() === 'shared_worker');
	assert.equal(workers.length, 2, 'each build gets its own shared worker');
});

test('an old tab that still works stays quiet while a container runs, offers Reload when it stops, and reloads only on click', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	serve(ours);
	const newer = await open();
	await says(newer, SENTENCE);
	// While `counter` is running in this engine tab, not a word is shown and it never reloads by itself.
	await sleep(2500);
	assert.equal(await updateNotice(first.page), null, 'stays quiet while a container runs');
	await has(first.page, other);

	// Stopping the running container lets the old tab offer Reload with only the exact words and button.
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	const shown = await until('the update notice', () => updateNotice(first.page), 20_000);
	assert.deepEqual(shown, {
		parts: [
			{ tag: 'SPAN', text: 'Cauldron has a newer version.' },
			{ tag: 'BUTTON', text: 'Reload' },
		],
		text: 'Cauldron has a newer version.Reload',
	});
	await sleep(2000);
	await has(first.page, other);

	// Starting a container again hides the notice immediately.
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.start('counter'));
	await until('the notice to hide while running', async () => (await updateNotice(first.page)) === null, 20_000);

	// Stopping it again brings Reload back, and clicking Reload updates the tab and unblocks the newer one.
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	await until('the update notice again', () => updateNotice(first.page), 20_000);
	await first.page.bringToFront();
	await first.page.click('.update-notice button');
	await until('the old tab to load the new version', async () => (await scripts(first.page)).includes(scriptIn(ours)), 20_000);
	await isQuiet(newer);
	assert.equal(await updateNotice(first.page), null);
});

test('a lone idle old tab offers Reload after focus when the server updates', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	await until('counter to stop', async () => !(await first.page.evaluate(async () => (await globalThis.testEngine.docker.containers.inspect('counter')).State.Running)), 20_000);
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	const shown = await until('the update notice', () => updateNotice(first.page), 20_000);
	assert.deepEqual(shown, {
		parts: [
			{ tag: 'SPAN', text: 'Cauldron has a newer version.' },
			{ tag: 'BUTTON', text: 'Reload' },
		],
		text: 'Cauldron has a newer version.Reload',
	});
	await has(first.page, other);
});

test('a second old tab without the engine stays quiet, and both old tabs reload together when the engine tab clicks Reload', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	const second = await open();
	await showsCounter(second);
	serve(ours);
	await second.bringToFront();
	await second.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(4000);
	assert.equal(await updateNotice(second), null, 'second old tab never offers Reload while counter runs');
	assert.equal(await updateNotice(first.page), null, 'engine tab stays quiet while counter runs');

	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	await first.page.bringToFront();
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await until('the engine tab to offer Reload', () => updateNotice(first.page), 20_000);
	await second.bringToFront();
	await second.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(2000);
	assert.equal(await updateNotice(second), null, 'second old tab still stays quiet even when idle');

	await first.page.bringToFront();
	await first.page.click('.update-notice button');
	await until('the engine tab to load the new version', async () => (await scripts(first.page)).includes(scriptIn(ours)), 20_000);
	await until('the second old tab to load the new version too', async () => (await scripts(second)).includes(scriptIn(ours)), 20_000);
	await sleep(4000);
	assert.equal(await said(first.page), '', 'engine tab is not locked out after reload');
	assert.equal(await said(second), '', 'second tab is not locked out after reload');
});

test('a paused container holds the update notice back', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.post('/containers/counter/pause'));
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(5000);
	assert.equal(await updateNotice(first.page), null, 'paused container blocks Reload');
});

test('an idle dev environment or terminal offers Reload, a program inside hides it, and clicking Reload right as a program starts says what runs and stays', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	for (const label of ['cauldron.environment', 'cauldron.terminal']) {
		await first.page.evaluate(async label => {
			const { docker } = globalThis.testEngine;
			const { Image } = await docker.containers.inspect('counter');
			await docker.containers.stop('counter').catch(() => {});
			await docker.containers.remove('gate', { force: true }).catch(() => {});
			const { Id } = await docker.containers.create({ name: 'gate', Image, Cmd: ['sleep', '1000000'], Labels: { [label]: 'shop' } });
			await docker.containers.start(Id);
		}, label);
		if (label === 'cauldron.environment') {
			serve(ours);
			await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
		}
		await until(`idle ${label} offers Reload`, () => updateNotice(first.page), 20_000);
		await first.page.evaluate(async () => {
			const { docker } = globalThis.testEngine;
			const { Id } = await docker.exec.create('gate', { Cmd: ['sleep', '500'], Tty: true, AttachStdout: true, AttachStdin: true });
			void docker.exec.start(Id);
		});
		await until(`${label} hides Reload once a program runs`, async () => (await updateNotice(first.page)) === null, 15_000);
		await first.page.evaluate(() => globalThis.testEngine.docker.containers.remove('gate', { force: true }));
	}

	// Re-check at the moment of the click: start a container and click Reload before the notice can disappear.
	await until('idle Reload notice before click-race', () => updateNotice(first.page), 20_000);
	await first.page.evaluate(async () => {
		const button = document.querySelector('.update-notice button');
		await globalThis.testEngine.docker.containers.start('counter');
		button.click();
	});
	const blocked = await until('blocked reason on click', async () => {
		const shown = await updateNotice(first.page);
		return shown && !shown.parts.some(p => p.tag === 'BUTTON') ? shown : null;
	}, 10_000);
	assert.match(blocked.text, /counter is running\./);
	await sleep(2000);
	await has(first.page, other);
});

test('an unsaved file holds the update notice back until it is closed', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await until('idle Reload notice', () => updateNotice(first.page), 20_000);
	await first.command('workbench.action.files.newUntitledFile');
	await until('untitled editor', () => first.page.$('.editor-instance .view-lines'), 15_000);
	await first.page.click('.editor-instance .view-lines');
	await first.page.keyboard.type('unsaved work');
	await until('Reload hides while file is unsaved', async () => (await updateNotice(first.page)) === null, 15_000);
	await first.command('workbench.action.revertAndCloseActiveEditor');
	await until('Reload returns after closing unsaved file', () => updateNotice(first.page), 15_000);
});

test('Reload with an idle dev environment and two tabs asks nothing, and an external Cancel keeps both tabs usable', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	const asked = [];
	let stay = true;
	first.answer = dialog => { asked.push(dialog.type()); return stay ? dialog.dismiss() : dialog.accept(); };
	await first.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		const { Image } = await docker.containers.inspect('counter');
		await docker.containers.stop('counter');
		const { Id } = await docker.containers.create({ name: 'gate', Image, Cmd: ['sleep', '1000000'], Labels: { 'cauldron.environment': 'shop' } });
		await docker.containers.start(Id);
	});
	const second = await open();
	await until('the second tab', async () => /gate/.test(await shown(second)), 60_000);
	serve(ours);
	await first.page.bringToFront();
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await until('the update notice', () => updateNotice(first.page), 20_000);
	await sleep(4000);
	// First verify that if an external beforeunload is cancelled, the peer tab stays put and the button comes back.
	await first.page.evaluate(() => {
		globalThis.__blockUnload = e => e.preventDefault();
		window.addEventListener('beforeunload', globalThis.__blockUnload);
	});
	await first.page.click('.update-notice button');
	await until('button to come back after Cancel', () => first.page.evaluate(() => document.querySelector('.update-notice button')?.disabled === false), 10_000);
	assert.deepEqual(asked, ['beforeunload']);
	await has(first.page, other);
	await has(second, other);
	assert.equal(await said(second), '', 'second tab must not go ahead when first tab cancels reload');

	// Now remove the external blocker: Reload with the idle dev environment asks nothing and updates both tabs.
	asked.length = 0;
	await first.page.evaluate(() => window.removeEventListener('beforeunload', globalThis.__blockUnload));
	await first.page.click('.update-notice button');
	await until('first tab loads new version', async () => (await scripts(first.page)).includes(scriptIn(ours)), 20_000);
	await until('second tab loads new version', async () => (await scripts(second)).includes(scriptIn(ours)), 20_000);
	await sleep(3000);
	assert.deepEqual(asked, [], 'the Reload click must not trigger a beforeunload prompt');
	assert.equal(await said(first.page), '');
	assert.equal(await said(second), '');
});

test('a project whose files are being copied holds the update notice back', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	await first.page.evaluate(() => {
		const archive = new ReadableStream({ start(it) { it.enqueue(new Uint8Array(512)); } });
		void (async () => {
			for await (const _ of await globalThis.testEngine.cauldron.environments.create({ name: 'shop', from: { folder: 'shop' }, archive })) {
				// keep reading
			}
		})().catch(() => {});
	});
	await until('engine reports copying files', async () => (await first.page.evaluate(() => globalThis.testEngine.cauldron.busy())).what === 'Copying files into shop', 15_000);
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(6000);
	assert.equal(await updateNotice(first.page), null, 'copying files holds the notice back');
});

test('a project running postCreateCommand holds the update notice back', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	const folder = fs.mkdtempSync(path.join(work, 'shop-'));
	fs.mkdirSync(path.join(folder, '.devcontainer'));
	fs.writeFileSync(path.join(folder, '.devcontainer/devcontainer.json'), JSON.stringify({ image: 'alpine:3.20.5', postCreateCommand: 'sleep 700' }));
	const tar = execFileSync('tar', ['-cf', '-', '-C', folder, '.devcontainer']).toString('base64');
	await first.page.evaluate(tar => {
		const archive = new Blob([Uint8Array.from(atob(tar), it => it.charCodeAt(0))]).stream();
		void (async () => {
			for await (const _ of await globalThis.testEngine.cauldron.environments.create({ name: 'shop', from: { folder: 'shop' }, archive })) {
				// keep reading
			}
		})().catch(() => {});
	}, tar);
	const top = () => first.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		return JSON.stringify(await Promise.all((await docker.containers.list()).map(async ({ Id, Names }) => [Names, (await docker.containers.top(Id)).Processes])));
	}).catch(error => error.message);
	await until('postCreateCommand runs', async () => /sleep 700/.test(await top()), 30_000);
	assert.equal((await first.page.evaluate(() => globalThis.testEngine.cauldron.busy())).what, 'shop is starting');
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(6000);
	assert.equal(await updateNotice(first.page), null, 'postCreateCommand holds the notice back');
});

test('one large file on its way holds the update notice back', { skip: !!OLD_PAGE }, async () => {
	await begin(other);
	await first.exec('', '').catch(() => {});
	await first.page.evaluate(() => globalThis.testEngine.docker.containers.stop('counter'));
	await first.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		const { Id } = await docker.containers.create({
			name: 'gate-file',
			Image: 'alpine:3.20.5',
			Cmd: ['sleep', '1000'],
			Labels: { 'cauldron.environment': 'gate-file', 'cauldron.environment.folder': '/work' },
		});
		await docker.containers.start(Id);
		const data = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(1 << 20));
				globalThis.finishFileUpload = () => controller.close();
			},
		});
		globalThis.fileUploadDone = globalThis.testEngine.cauldron.files.write({ container: 'gate-file' }, '/big.bin', data);
	});
	await until('engine reports copying single file', async () => (await first.page.evaluate(() => globalThis.testEngine.cauldron.busy())).what === 'Copying files into gate-file', 15_000);
	serve(ours);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await sleep(6000);
	assert.equal(await updateNotice(first.page), null, 'streaming one large file holds the notice back');
	await first.page.evaluate(async () => {
		globalThis.finishFileUpload();
		await globalThis.fileUploadDone;
	});
	await until('engine becomes idle after file upload', async () => (await first.page.evaluate(() => globalThis.testEngine.cauldron.busy())).what === null, 15_000);
	await first.page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await until('update notice appears once file upload finishes', async () => (await updateNotice(first.page))?.text.includes('Cauldron has a newer version.'), 20_000);
});
