// What a project needs, if somebody does not give it: "Not Now", "Start Without", and what `docker compose up` in
// a terminal of the project does afterwards. With the real machine. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const OWN = `
dev:
  image: alpine:3.20.5
needs:
  env:
    SHOP_KEY: For payments
  files:
    ~/.shoprc: Your settings of the shop
`;
/** Not a word about Cauldron in here: the same file has to work with Docker. */
const COMPOSE = `
services:
  api:
    image: alpine:3.20.5
    command: sh -c 'echo "key=[$$KEY]"; ls -la /root/; sleep 100000'
    environment: { KEY: "\${SHOP_KEY}" }
    volumes: ['~/.shoprc:/root/.shoprc:ro']
    stop_signal: KILL
  db:
    image: alpine:3.20.5
    command: sleep 100000
    stop_signal: KILL
`;

let editor;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(JSON.stringify(await project().catch(String)), String(error.message).slice(0, 2000));
		throw error;
	}
});

const project = () => editor.page.evaluate(async () => {
	const [shop] = await globalThis.testEngine.cauldron.environments.list();
	return shop && { text: shop.text, needs: shop.needs?.map(({ name, state }) => `${name} ${state}`), rows: Object.fromEntries(shop.containers.map(({ name, state, text }) => [name, `${state}: ${text}`])) };
});
const QUESTION = '.cauldron-dialog.corner';
const row = name => until(`${name} to have a state`, async () => (await project())?.rows[name]);
const runs = name => until(`${name} to run`, async () => (await row(name)).startsWith('running'), PATIENCE / 2);
const question = () => until('the question', () => editor.page.$(QUESTION), PATIENCE / 2);
const noQuestion = () => until('the question to go', async () => !await editor.page.$(QUESTION), 30_000);
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
const inShop = async script => (await editor.exec('shop-dev', `export PATH=$PATH:/opt/cauldron/bin; cd /workspaces/shop; exec 2>&1; ${script}\ntrue`)).trim();
/** What the page does for the button that starts a container. */
const start = name => editor.page.evaluate(name => {
	void (async () => { for await (const _ of await globalThis.testEngine.cauldron.environments.open('shop', { containers: [name] })); })().catch(error => { globalThis.startFailed = String(error); });
}, name);

before(async () => {
	editor = await openPage({ address: '' });
	await editor.exec('', '').catch(() => {});
	await editor.page.evaluate(async (own, compose) => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: 'shop' });
		for (const [name, text] of [['.cauldron', own], ['compose.yaml', compose]]) await cauldron.files.write({ volume: 'shop' }, `/${name}`, new TextEncoder().encode(text));
		void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: 'shop' } })); })().catch(() => {});
	}, OWN, COMPOSE);
});
after(() => editor?.close());

test('after "Not Now", everything else runs, and nobody asks again by themselves', async () => {
	await question();
	await press('Not Now');
	await noQuestion();
	await runs('shop-dev');
	await runs('db');
	await sleep(3000);
	assert.equal(await editor.page.$(QUESTION), null);
	await shot('not-now');
	assert.ok(!(await row('api')).startsWith('running'));
});

test('"docker compose up" says what is missing, and what to do', async () => {
	const said = await inShop('docker compose up -d; echo "ended $?"');
	assert.match(said, /the project does not have ~\/\.shoprc yet\. Start api with its button in Cauldron/);
	assert.match(said, /ended 1$/);
	// Whatever does not need it works.
	assert.match(await inShop('docker compose up -d db; echo "ended $?"'), /ended 0$/);
});

test('to start the one that needs it asks again, and it starts without', async () => {
	await start('api');
	await question();
	await press('Start Without');
	await noQuestion();
	await runs('api');
	const said = await editor.exec('shop-api-1', 'echo "key=[$KEY]"; ls -A /root');
	assert.match(said, /key=\[\]/);
	assert.ok(!said.includes('.shoprc'), said);
	await shot('without');
});

test('"docker compose up" in the project knows that too', async () => {
	const said = await inShop('docker compose up -d; echo "ended $?"');
	assert.match(said, /~\/\.shoprc is not mounted, because the project does without it/);
	assert.match(said, /ended 0$/);
	assert.match(await inShop('docker compose down; docker compose up -d; echo "ended $?"'), /ended 0$/);
	await runs('api');
	const settings = await inShop('docker compose logs api');
	assert.match(settings, /key=\[\]/);
});

test('it is the same after a reload, without a question', async () => {
	await editor.reload();
	await editor.exec('', '').catch(() => {});
	await runs('shop-dev');
	await runs('api');
	assert.equal(await editor.page.$('.cauldron-dialog'), null);
	assert.deepEqual((await project()).needs, ['SHOP_KEY skipped', '~/.shoprc skipped']);
	assert.match(await inShop('docker compose up -d --force-recreate; echo "ended $?"'), /ended 0$/);
	await runs('api');
});

test('a project that gets both has them in "docker compose up", too', async () => {
	await editor.page.evaluate(async (own, compose) => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.containers.stop('shop-api-1');
		await docker.volumes.create({ Name: 'blog' });
		for (const [name, text] of [['.cauldron', own], ['compose.yaml', compose]]) await cauldron.files.write({ volume: 'blog' }, `/${name}`, new TextEncoder().encode(text));
		void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: 'blog' } })); })().catch(() => {});
	}, OWN.replace('~/.shoprc', '~/.shoprc.d'), COMPOSE.replaceAll('.shoprc', '.shoprc.d'));
	await question();
	const given = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-without-'));
	fs.mkdirSync(path.join(given, '.shoprc.d'));
	fs.writeFileSync(path.join(given, '.shoprc.d/settings'), 'colour=invented\n');
	await until('the field', () => editor.page.$(`${QUESTION} input:enabled`));
	await editor.page.type(`${QUESTION} input`, 'invented-key');
	const choose = await editor.page.$(`${QUESTION} ::-p-text(Choose Folder)`);
	const [chooser] = await Promise.all([editor.page.waitForFileChooser(), choose.click()]);
	await chooser.accept([path.join(given, '.shoprc.d')]);
	await until('the folder in the question', async () => /with 1 file/.test(await editor.text(`${QUESTION} .chosen`)));
	await press('Give to blog');
	await noQuestion();
	const inBlog = script => editor.exec('blog-dev', `export PATH=$PATH:/opt/cauldron/bin; cd /workspaces/blog; exec 2>&1; ${script}\ntrue`);
	await until('the folder in the project', async () => (await inBlog('cat ~/.shoprc.d/settings')).includes('colour=invented'), 60_000);
	// The variables of a project are there for what starts from now on.
	const said = await inBlog('docker compose down; docker compose up -d; echo "ended $?"; docker compose exec -T api cat /root/.shoprc.d/settings; docker compose logs api; docker run --rm -v ~/.shoprc.d:/x:ro alpine:3.20.5 sh -c "echo it=runs; sed s/colour/again/ /x/settings"; docker inspect blog-dev');
	assert.match(said, /ended 0/, said);
	assert.match(said, /^it=runs\s+again=invented/m, said);
	assert.match(said, /"Source": "\/root\/\.shoprc\.d"/, said);
	assert.ok(!said.slice(said.indexOf('"HostConfig"')).includes('invented'), 'docker inspect has no contents');
	// Whatever the person has not given stays out of reach, also by its own path.
	assert.match(await inBlog('docker run --rm -v /root/.shoprc:/x alpine:3.20.5 echo it=runs'), /^(?![^]*it=runs)[^]*cannot mount/);
	assert.match(said, /colour=invented/, said);
	assert.match(said, /key=\[invented-key\]/, said);
});
