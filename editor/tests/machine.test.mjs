// The page as people open it: the real machine runs real images. They come from the project's mirror, or from
// Docker Hub if there is none. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { distDir, workDir } from '../scripts/paths.mjs';
import { openPage, sleep, until } from './harness.mjs';

/** Pulling an image and starting its first program. */
const PATIENCE = 120_000;

let editor;
before(async () => { editor = await openPage({ address: '' }); });
after(() => editor?.close());

const isRunning = name => until(`${name} to run`, async () => new RegExp(`${name}\\s*running`).test(await editor.trees()), 60_000);

test('switching terminal tabs sends the next key to the selected shell', async () => {
	const { page } = editor;
	const command = (name, ...args) => editor.command(`workbench.action.terminal.${name}`, ...args);
	const open = async name => {
		await command('new');
		await editor.typeInTerminal(`echo ${name}\r`);
		await until(name, async () => (await editor.terminal()).split('\n').includes(name));
		return page.$('.terminal-wrapper.active .xterm-helper-textarea');
	};
	// typeInTerminal clicks into the shell, which would conceal a lost first key.
	const type = async (shell, word) => {
		assert.ok(await shell.evaluate(el => el === document.activeElement), word);
		await page.keyboard.type(`echo ${word}\r`);
		await until(word, async () => (await editor.terminal()).split('\n').includes(word));
	};
	try {
		const first = await open('one');
		const second = await open('two');
		await page.click('.monaco-list-row[data-index="0"] .terminal-tabs-entry', { offset: { x: 10, y: 10 } });
		await type(first, 'clicked');
		await command('focusNext');
		await type(second, 'next');
		await command('switchTerminal', '1: terminal');
		await type(first, 'switched');

		await command('focusTabs');
		await page.keyboard.press('ArrowDown');
		assert.ok(await page.$('.monaco-list:focus .monaco-list-row.focused[data-index="1"] .terminal-tabs-entry'));
		await page.keyboard.press('Enter');
		await type(second, 'opened');
		await command('focusTabs');
		await page.keyboard.press('F2');
		// VS Code can ask for the name inline or in Quick Input.
		await until('rename field', () => page.$('.terminal-tabs-entry input:focus, .quick-input-widget input:focus'));
		await page.keyboard.type('builder');
		await page.keyboard.press('Enter');
		await until('new tab name', async () => (await editor.text('.monaco-list-row[data-index="1"] .terminal-tabs-entry')).includes('builder'));
	} finally {
		await command('killAll');
		await until('both terminals to close', async () => !/terminal\S*\s*running/.test(await editor.trees()));
	}
});

test('pulls an image and runs it', { timeout: 2 * PATIENCE }, async () => {
	assert.doesNotMatch(await editor.trees(), /alpine/);
	await editor.run('web', { ms: PATIENCE });
	assert.match(await editor.trees(), /alpine:3\.20\.5/);
	await isRunning('web');
});

test('has the shell and the programs of the image in its terminal', { timeout: PATIENCE }, async () => {
	await editor.command('cauldron.openTerminal', 'web');
	await editor.typeInTerminal('echo kept > /root/note; cat /etc/alpine-release | tr . -; ls /root\r');
	await until('the answer', async () => /^3-20-5\nnote$/m.test(await editor.terminal()), 30_000);
});

test('has the same files in the explorer, in a container and in its own terminal', { timeout: 2 * PATIENCE }, async () => {
	await editor.run('writer', { options: '-v notes:/notes', command: `sh -c 'echo from a container > /notes/a.txt; sleep 1000'` });
	await isRunning('writer');
	await editor.command('cauldron.openFiles', { volume: 'notes' });
	await editor.command('cauldron.openFiles', { volume: 'notes', path: '/a.txt' });
	await until('the text of the file', async () => await editor.text('.view-lines') === 'from a container');
	await editor.page.click('.view-lines');
	await editor.goToEnd();
	await editor.page.keyboard.type('and from the editor');
	await editor.save();
	await until('the file to be saved', async () => !await editor.page.$('.tab.active.dirty'));

	await editor.command('cauldron.newTerminal');
	await editor.typeInTerminal(`cat a.txt; echo; docker ps --format '{{.Names}}' | sort\r`);
	await until('the answer', async () => /^from a container\nand from the editor\ncauldron-terminal\nweb\nwriter$/m.test(await editor.terminal()), 60_000);
	await editor.typeInTerminal('exit\r');
	await editor.command('workbench.view.extension.cauldron');
	await until('its end', async () => !/cauldron-terminal\s*running/.test(await editor.trees()));
});

test('shows a web page that a container serves', { timeout: 2 * PATIENCE }, async () => {
	await editor.run('site', { image: 'nginx:alpine', command: '', options: '-p 8080:80', ms: PATIENCE });
	await isRunning('site');
	await editor.command('cauldron.show', { view: 'preview', params: { address: 'http://localhost:8080/' } });
	const origin = editor.server.origin.replace('//', '//8080.');
	await until('the page', async () => {
		const app = editor.page.frames().find(frame => frame.url().startsWith(origin) && !frame.url().includes('/.cauldron/'));
		return app && await app.evaluate(() => document.body.innerText.includes('Welcome to nginx!'));
	}, PATIENCE);
});

test('has the containers and their files again after a reload', { timeout: 2 * PATIENCE }, async () => {
	await editor.reload();
	await until('the containers', async () => /web\s*stopped/.test(await editor.trees()), 60_000);
	await editor.command('cauldron.start', 'web');
	await isRunning('web');
	await editor.command('cauldron.openTerminal', 'web');
	await editor.typeInTerminal('cat /root/note\r');
	await until('the file', async () => /^kept$/m.test(await editor.terminal()), 30_000);
});

// The last one, because the server does not come back.
test('goes on when the server of the page has ended', { timeout: 2 * PATIENCE }, async () => {
	await editor.command('cauldron.newTerminal');
	await editor.typeInTerminal('clear; docker exec web uname -m\r');
	await until('the terminal to work', async () => /^\w+64$/m.test(await editor.terminal()), 60_000);
	await editor.server.close();
	const before = editor.log.length;
	// Workers without work go after 20 s, so these need new ones: for programs, for images, and for files.
	await sleep(25_000);
	const missing = () => editor.log.slice(before).filter(line => /request failed: .*\/machine\//.test(line));
	await editor.typeInTerminal(`clear; for i in $(seq 10); do docker run --rm alpine:3.20.5 true || echo FAILED; done; docker run --rm alpine:3.20.5 sh -c 'for i in $(seq 20); do sleep 1 & done; wait; echo all of them'\r`);
	await until('many programs', async () => /^all of them$/m.test(await editor.terminal()), 60_000);
	assert.doesNotMatch(await editor.terminal(), /^FAILED$/m);
	await editor.typeInTerminal('clear; docker commit web kept >/dev/null; docker run --rm kept cat /root/note; docker cp -q web:/etc/alpine-release - | tar -tf -\r');
	await until('an image and a file', async () => /^kept\nalpine-release$/m.test(await editor.terminal()), 60_000);
	assert.deepEqual(missing(), []);
	assert.match(await editor.trees(), /web\s*running/);
});

test('says why a program cannot start, and goes on when it can', { timeout: 3 * PATIENCE }, async () => {
	// The server has another version of the workers than the page, as after an update at the wrong moment.
	const folder = fs.mkdtempSync(path.join(workDir, 'tmp-other-version-'));
	fs.cpSync(path.join(distDir, 'web'), folder, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
	const worker = path.join(folder, 'machine/program-worker.js');
	const right = fs.readFileSync(worker);
	fs.writeFileSync(worker, `${right}\n// Another version.\n`);
	const page = await openPage({ address: '', folder });
	try {
		await page.command('cauldron.newTerminal');
		await until('the reason', async () => /another version of Cauldron/.test(await page.text('.notifications-toasts')), 60_000);
		fs.writeFileSync(worker, right);
		await page.run('later', { ms: PATIENCE });
		await until('later to run', async () => /later\s*running/.test(await page.trees()), 60_000);
		assert.ok(!page.log.some(line => /kernel broke/.test(line)));
	} catch (error) {
		await page.screenshot(path.join(workDir, 'other-version.png'));
		throw new Error(`${error.message}\n${await page.terminal().catch(() => '')}\n${page.log.slice(-30).join('\n')}`);
	} finally {
		await page.close();
		fs.rmSync(folder, { recursive: true, force: true });
	}
});
