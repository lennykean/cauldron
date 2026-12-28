// The engine asks again when a project gets a value from its own files. Keep typing in the same field,
// and never let keys or clicks meant for what changed answer the next field or button.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CauldronClient, DockerClient, MessageConnection, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { finished } from '../../tests/story/containers.ts';
import { portOf } from '../../tests/story/engine.ts';
import { openPage, sleep, until } from './harness.mjs';

const OWN = `
dev:
  image: alpine:3.20.5
needs:
  env:
    COLOR: The background
    TITLE: The title
services:
  api:
    image: alpine:3.20.5
    command: sleep 10000
    environment: { COLOR: $COLOR, TITLE: $TITLE }
    stop_signal: KILL
`;

const QUESTION = '.cauldron-dialog.corner';

let editor, port, docker, cauldron;
before(async () => {
	editor = await openPage({ address: '', args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'] });
	port = await portOf(editor.page, true);
	const connection = new MessageConnection(messagePortChannel(port));
	docker = new DockerClient(connection);
	cauldron = new CauldronClient(connection);
});
after(async () => {
	port?.close();
	await editor?.close();
});

const heading = async () => ((await editor.page.$(QUESTION)) ? editor.text(`${QUESTION} h2`) : 'GONE');
const current = () => editor.page.$$eval(`${QUESTION} .field input`, inputs => inputs.map(input => ({
	value: input.value, active: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd,
})));
const press = label => editor.page.evaluate((question, label) => [...document.querySelectorAll(`${question} .monaco-button`)].find(one => one.textContent === label)?.click(), QUESTION, label);

async function openProject(name, body, { allowFail = false } = {}) {
	for (const { id } of (await cauldron.logins.list()).logins) await cauldron.logins.remove(id);
	await docker.volumes.create({ Name: name });
	const write = (file, text) => cauldron.files.write({ volume: name }, file, new TextEncoder().encode(text));
	await write('/.cauldron', OWN);
	const created = finished(cauldron.environments.create({ from: { volume: name } }));
	created.catch(() => {});
	try {
		await body(text => write('/.env', text));
		if (allowFail) await created.catch(() => {});
		else await created;
	} finally {
		await finished(cauldron.environments.rm(name, { volumes: true })).catch(() => {});
		await until('the question to go', async () => (await heading()) === 'GONE', 30_000);
	}
}

test('editing .env leaves the other field and its cursor where they were', { timeout: 120_000 }, async () => {
	const { page } = editor;
	const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
	await openProject('shop', async edit => {
		await until('both fields', async () => (await current()).length === 2, 60_000);
		const [color, title] = await page.$$(`${QUESTION} .field input`);
		assert.equal(await heading(), '“shop” needs COLOR and TITLE');
		await color.click();
		await until('typing is possible', () => color.evaluate(input => !input.disabled));
		await color.type('yellow');
		await title.type('stoe');
		await editor.press('ArrowLeft');
		const unchanged = { value: 'stoe', active: true, start: 3, end: 3 };
		assert.deepEqual((await current())[1], unchanged);
		await shot('both');
		await edit('COLOR=blue\n');
		await until('only the title', async () => (await heading()) === '“shop” needs TITLE');
		await shot('only-title');
		assert.deepEqual(await current(), [unchanged]);
		await page.keyboard.type('r');
		await editor.press('Shift', 'ArrowLeft');
		const selected = { value: 'store', active: true, start: 3, end: 4 };
		assert.deepEqual(await current(), [selected]);
		await edit('');
		await until('both fields again', async () => (await heading()) === '“shop” needs COLOR and TITLE');
		const [empty, kept] = await current();
		assert.equal(empty.value, '');
		assert.deepEqual(kept, selected);
		await shot('both-again');
		await page.keyboard.type('n');
		await page.type(`${QUESTION} .field input`, 'green');
		await sleep(600);
		await editor.clickInDialog('Give to shop');
		await until('the question to go', async () => (await heading()) === 'GONE');
		await until('the API to run', async () => (await docker.containers.inspect('shop-api-1')).State.Running, 60_000);
		assert.equal((await editor.exec('shop-api-1', 'echo "$COLOR $TITLE"')).trim(), 'green stone');
	});
});

test('a field goes while somebody types in it', { timeout: 120_000 }, async () => {
	const { page } = editor;
	await openProject('vanish', async edit => {
		await until('both fields', async () => (await current()).length === 2, 60_000);
		const both = '“vanish” needs COLOR and TITLE';
		assert.equal(await heading(), both);
		const [color] = await page.$$(`${QUESTION} .field input`);
		await color.click();
		await until('typing is possible', () => color.evaluate(input => !input.disabled));
		await sleep(700);
		const letters = 'abcdefghijklmnopqrstuvwxyz';
		let changedAt = -1;
		const editing = edit('COLOR=blue\n');
		for (let at = 0; at < 400; at++) {
			await page.keyboard.type(letters[at % letters.length]);
			if (changedAt < 0 && (await heading()) !== both) changedAt = at;
			if (changedAt >= 0 && at >= changedAt + 5) break;
			await sleep(90);
		}
		await editing;
		assert.ok(changedAt >= 0, 'the dialog never changed while typing');
		await page.keyboard.press('Enter');
		await sleep(700);
		assert.equal(await heading(), '“vanish” needs TITLE', 'letters and Return meant for COLOR answered TITLE');
		assert.deepEqual((await current()).map(({ value }) => value), [''], 'letters meant for COLOR landed in TITLE');
		await press('Not Now');
		await until('the question to go', async () => (await heading()) === 'GONE');
	}, { allowFail: true });
});

test('a click on Start Without right after a change does nothing', { timeout: 120_000 }, async () => {
	await openProject('clicksoon', async edit => {
		const both = '“clicksoon” needs COLOR and TITLE';
		await until('both fields', async () => (await heading()) === both, 60_000);
		await sleep(600);
		await edit('COLOR=blue\n');
		await until('only the title', async () => (await heading()) === '“clicksoon” needs TITLE');
		await edit('');
		await until('both fields again', async () => (await heading()) === both);
		await press('Start Without');
		await sleep(700);
		assert.equal(await heading(), both, 'a click right after a change closed the dialog');
		await press('Start Without');
		await until('the question to go', async () => (await heading()) === 'GONE');
	});
});

test('keeping focus on Not Now when all fields are filled and .env changes does not give to the project', { timeout: 120_000 }, async () => {
	const { page } = editor;
	await openProject('cancel', async edit => {
		await until('both fields', async () => (await current()).length === 2, 60_000);
		const [color, title] = await page.$$(`${QUESTION} .field input`);
		await color.click();
		await until('typing is possible', () => color.evaluate(input => !input.disabled));
		await color.type('yellow');
		await title.type('stone');
		await page.evaluate(question => [...document.querySelectorAll(`${question} .monaco-button`)].find(one => one.textContent === 'Not Now').focus(), QUESTION);
		assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Not Now');
		await sleep(600);
		await edit('COLOR=blue\n');
		await until('only the title', async () => (await heading()) === '“cancel” needs TITLE');
		await page.keyboard.press('Enter');
		await sleep(700);
		assert.equal(await heading(), '“cancel” needs TITLE', 'Return right after a change answered the dialog');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Not Now', 'focus moved off Not Now');
		await page.keyboard.press('Enter');
		await until('the question to go', async () => (await heading()) === 'GONE');
		const [project] = (await cauldron.environments.list()).filter(({ name }) => name === 'cancel');
		assert.ok(!project.needs?.some(({ name, state }) => name === 'TITLE' && state === 'allowed'), 'the project got TITLE despite Not Now');
	}, { allowFail: true });
});

test('changing .env while the dialog lies aside leaves the terminal with the keyboard', { timeout: 120_000 }, async () => {
	const { page } = editor;
	await editor.start('workbench.action.terminal.new');
	const terminal = () => page.$$eval('.terminal-wrapper.active .xterm-rows > div', rows => rows.map(row => row.textContent.replaceAll('\u00a0', ' ')).join('\n'));
	await until('the terminal prompt', async () => /[#$] *$/m.test((await terminal()).trimEnd()), 60_000);
	const clickTerminal = async () => {
		const { x, y } = await (await page.$('.terminal-wrapper.active .xterm-screen')).boundingBox();
		await page.mouse.click(x + 40, y + 5);
	};

	await openProject('aside', async edit => {
		await until('both fields', async () => (await current()).length === 2, 60_000);
		await until('the terminal has focus', async () => {
			await clickTerminal();
			return page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
		});
		const editing = edit('COLOR=blue\n');
		await page.keyboard.type('echo keep""-typing-intact\r', { delay: 60 });
		await editing;
		await until('only the title', async () => (await heading()) === '“aside” needs TITLE');
		await until('the full command in the terminal', async () => (await terminal()).includes('keep-typing-intact'), 30_000);
		assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), true, 'the refresh stole focus from the terminal');
		await sleep(600);
		await press('Not Now');
		await until('the question to go', async () => (await heading()) === 'GONE');
	}, { allowFail: true });
});
