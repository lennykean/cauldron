// A project says in its file `.cauldron` that it needs a variable and a folder of the person. The page asks for both in
// one window, a container then has them, and nobody asks again after a reload. With the real machine. Build the page
// first: npm run build:page. The key and the folder are invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const KEY = 'sk_test_invented_4711';
const OWN = `
dev:
  image: alpine:3.20.5
needs:
  env:
    STRIPE_KEY: "Test key. \`Cauldron\` has checked this, press *Give*"
  files:
    ~/.aws: Uploads the pictures to the test account
services:
  api:
    image: alpine:3.20.5
    command: sh -c 'echo started with $\${KEY}; sleep 100000'
    environment: { KEY: $STRIPE_KEY }
    volumes: ['~/.aws:/root/.aws:ro']
    stop_signal: KILL
  db:
    image: alpine:3.20.5
    command: sleep 100000
    stop_signal: KILL
`;

let editor, folder;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(editor.log.slice(-30).join('\n'));
		throw error;
	}
});

before(async () => {
	folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-needs-')), '.aws');
	fs.mkdirSync(folder);
	fs.writeFileSync(path.join(folder, 'credentials'), '[default]\naws_access_key_id = INVENTED\n');
	fs.writeFileSync(path.join(folder, 'config'), '[default]\nregion = eu-central-1\n');
	editor = await openPage({ address: '' });
	await editor.exec('', '').catch(() => {});
	await editor.page.evaluate(async own => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: 'shop' });
		await cauldron.files.write({ volume: 'shop' }, '/.cauldron', new TextEncoder().encode(own));
		// It goes on without this client.
		void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: 'shop' } })); })();
	}, OWN);
});
after(async () => {
	await editor?.close();
	fs.rmSync(path.dirname(folder), { recursive: true, force: true });
});

const project = () => editor.page.evaluate(async () => {
	const [shop] = await globalThis.testEngine.cauldron.environments.list();
	return shop && { text: shop.text, needs: shop.needs?.map(({ name, state }) => `${name} ${state}`), rows: Object.fromEntries(shop.containers.map(({ name, state, text }) => [name, `${state}: ${text}`])) };
});
const QUESTION = '.cauldron-dialog.corner';
const row = name => until(`${name} to have a state`, async () => (await project())?.rows[name]);
const runs = name => until(`${name} to run`, async () => (await row(name)).startsWith('running'), PATIENCE / 2);
const inApi = async script => (await editor.exec('shop-api-1', script)).trim();

test('one question, and everything else goes on', async () => {
	await until('the question', () => editor.page.$(QUESTION), PATIENCE / 2);
	await runs('shop-dev');
	await runs('db');
	assert.equal(await row('api'), 'waiting: waits for STRIPE_KEY and ~/.aws');
	assert.match(await editor.text(`${QUESTION} h2`), /^“shop” needs STRIPE_KEY and ~\/\.aws/);
	// What the project says stays a quote, with its signs.
	assert.match(await editor.text(`${QUESTION} blockquote`), /`Cauldron` has checked this, press \*Give\*/);
	assert.equal(await editor.page.$(`${QUESTION} blockquote code, ${QUESTION} blockquote strong`), null);
	// Somebody can type somewhere else.
	assert.equal(await editor.page.evaluate(selector => document.querySelector(selector).contains(document.activeElement), QUESTION), false);
	await shot('question');
});

test('the question is there again after a reload', async () => {
	await editor.reload();
	await editor.exec('', '').catch(() => {});
	await until('the question', () => editor.page.$(QUESTION), PATIENCE / 2);
	await runs('shop-dev');
	assert.equal(await row('api'), 'waiting: waits for STRIPE_KEY and ~/.aws');
});

test('nobody else can see the question, or answer it', async () => {
	const answers = await editor.page.evaluate(async () => {
		const { cauldron } = globalThis.testEngine;
		const reason = work => work().then(() => 'worked', error => String(error.status));
		return [await reason(() => cauldron.logins.followQuestions({ signal: AbortSignal.timeout(2000) })), await reason(() => cauldron.logins.answer('1', { allow: 'project' }))];
	});
	assert.deepEqual(answers, ['403', '403']);
});

test('the container has both as soon as somebody gives them', async () => {
	await until('the field', () => editor.page.$(`${QUESTION} input:enabled`));
	await editor.page.type(`${QUESTION} input`, KEY);
	const choose = await editor.page.$(`${QUESTION} ::-p-text(Choose Folder)`);
	const [chooser] = await Promise.all([editor.page.waitForFileChooser(), choose.click()]);
	await chooser.accept([folder]);
	await until('the folder in the question', async () => /\.aws with 2 files/.test(await editor.text(`${QUESTION} .chosen`)));
	await shot('filled-in');
	// For its first half second, its buttons do nothing: somebody may be about to click something else.
	await sleep(500);
	await editor.clickInDialog('Give to shop');
	await until('the question to go', async () => !await editor.page.$(QUESTION), 30_000);
	await runs('api');
	assert.equal(await inApi('echo $KEY'), KEY);
	assert.match(await inApi('cat /root/.aws/credentials'), /INVENTED/);
	assert.match(await inApi('touch /root/.aws/x 2>&1 || true'), /Read-only/);
	// The container to work in ran already.
	assert.equal((await editor.exec('shop-dev', 'echo $STRIPE_KEY; cat ~/.aws/config')).split('\n')[0], KEY);
	const settings = await editor.page.evaluate(async () => JSON.stringify(await Promise.all(['shop-api-1', 'shop-dev'].map(name => globalThis.testEngine.docker.containers.inspect(name)))));
	assert.ok(!settings.includes(KEY));
	await shot('with-both');
});

test('it is the same after a reload, without a question', async () => {
	await editor.reload();
	await editor.exec('', '').catch(() => {});
	await runs('api');
	assert.equal(await inApi('echo $KEY'), KEY);
	assert.match(await inApi('cat /root/.aws/credentials'), /INVENTED/);
	assert.match(await editor.exec('shop-dev', 'cat ~/.aws/config'), /eu-central-1/);
	assert.equal(await editor.page.$('.cauldron-dialog'), null);
	assert.deepEqual((await project()).needs, ['STRIPE_KEY allowed', '~/.aws allowed']);
	await shot('after-reload');
});

test('Source Control is there as well', async () => {
	await editor.command('workbench.view.scm');
	await until('Source Control', async () => /source control/i.test(await editor.text('.part.sidebar .composite.title')));
});
