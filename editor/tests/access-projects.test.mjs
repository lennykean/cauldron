// "Let shop use blog?": what a person sees when a program of one project wants something of another one. With the real
// machine, so that the questions come from `docker` and from a connection in a container. Build the page first: npm run
// build:page.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const DIALOG = '.cauldron-dialog';
const PORT = 18173;
/** The browser finds nothing but this PC, whatever a page wants. */
const ARGS = ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'];

let home, shop;
const shot = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(await dialog().catch(() => ''), shop.log.slice(-15).join('\n'));
		throw error;
	}
});

const engine = (body, ...args) => home.page.evaluate(body, ...args);
/** Never fails, and also says what went wrong. */
const inside = async (container, script) => (await home.exec(container, `export PATH=$PATH:/opt/cauldron/bin; exec 2>&1; ${script}\ntrue`)).trim();
const inShop = script => inside('shop-dev', script);
const FIND = 'docker inspect -f "{{.Name}}" blog-db';
const CONNECT = `nc host.docker.internal ${PORT} < /dev/null || echo refused`;

const stateOf = name => engine(async name => (await globalThis.testEngine.cauldron.access.get('shop')).lines.find(({ what }) => what === name)?.state, name);
const dialog = () => shop.text(DIALOG);
const question = title => until(`the question "${title}"`, async () => (await shop.text(`${DIALOG} h2`)).includes(title), 60_000);
const isGone = () => until('the question to go', async () => !await shop.page.$(DIALOG), 30_000);
/** The first half second protects a click that was meant for something else. */
const press = async label => { await sleep(700); await shop.clickInDialog(label); };
/** Clicks on the page Access, as somebody does. */
const pick = (project, state) => until(`"${state}" for ${project}`, async () => (await shop.webview('access', 60_000)).evaluate((project, state) => {
	const line = [...document.querySelectorAll('[role=radiogroup]')].find(it => it.firstElementChild?.textContent === project);
	const choice = line?.querySelector(`input[aria-label="${state}"]`);
	choice?.click();
	return !!choice;
}, project, state), 30_000);
const shows = (project, state) => until(`${project} on "${state}"`, async () => (await shop.webview('access')).evaluate((project, state) => {
	const line = [...document.querySelectorAll('[role=radiogroup]')].find(it => it.firstElementChild?.textContent === project);
	return !!line?.querySelector(`input[aria-label="${state}"]`)?.checked;
}, project, state), 30_000);

before(async () => {
	home = await openPage({ address: '', args: ARGS });
	await home.exec('', '').catch(() => {});
	await engine(async () => {
		const { docker, cauldron } = globalThis.testEngine;
		for (const name of ['shop', 'blog']) {
			await docker.volumes.create({ Name: name });
			await cauldron.files.write({ volume: name }, '/.cauldron', new TextEncoder().encode('dev:\n  image: alpine:3.20.5\n'));
			for await (const _ of await cauldron.environments.create({ from: { volume: name } }));
		}
	});
	const started = await inside('blog-dev', `docker run -d --name blog-db -p ${PORT}:80 -v blog-data:/data alpine:3.20.5 sh -c 'echo the posts > /data/posts; nc -lk -p 80 -e cat /data/posts'`);
	assert.match(started, /[0-9a-f]{64}$/);
	shop = await home.openWindow('?project=shop');
	await until('the keyboard', () => shop.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), 60_000);
}, { timeout: PATIENCE * 2 });
after(() => home?.close());

test('from the beginning, nothing of another project is there, and nobody is asked', async () => {
	assert.equal(await stateOf('blog'), 'never');
	assert.match(await inShop(FIND), /no such (object|container)/i);
	assert.equal(await inShop(CONNECT), 'refused');
	assert.match(await inShop('docker run --rm -v blog-data:/x alpine:3.20.5 ls /x'), /"blog-data" is already in use by another environment/);
	assert.equal(await dialog(), '');
});

test('somebody chooses "Asks first" on the page Access', async () => {
	await shop.command('cauldron.showAccess');
	await pick('blog', 'Asks first');
	await question('Let shop ask to use blog?');
	await sleep(400);
	await shot('access-asks-first');
	await press('Allow');
	await isGone();
	await shows('blog', 'Asks first');
	assert.equal(await stateOf('blog'), 'asks');
	await shot('access-asks');
	// A list is not a wish.
	assert.ok(!(await inShop('docker ps -a')).includes('blog'));
	assert.equal(await dialog(), '');
});

test('many programs at once are one question, and No is its first answer', async () => {
	const all = inShop(`for i in $(seq 10); do ${FIND} & docker volume inspect blog-data & done; wait`);
	await question('Let shop use blog?');
	await sleep(3000);
	const text = await dialog();
	assert.match(text, /shop-dev wants the (container blog-db|volume blog-data)/);
	assert.match(text, /Programs in shop can then read, copy and change [^.]* of blog/);
	assert.equal((await shop.page.$$(DIALOG)).length, 1);
	// The other one is grey, and each system has its own order.
	assert.deepEqual(await shop.page.$$eval(`${DIALOG} .monaco-button`, all => all.map(it => `${it.textContent.trim()} ${it.classList.contains('secondary')}`).sort()), ['Allow for shop true', 'No false']);
	await shot('access-let-shop-use-blog');
	// It does not take the keyboard from somebody who types in the terminal or the editor.
	assert.ok(await shop.page.evaluate(dialog => !document.activeElement.closest(dialog), DIALOG));
	await shop.press('Enter');
	assert.ok(await shop.page.$(DIALOG), 'a key has answered the question');
	await press('No');
	await isGone();
	assert.ok(!(await all).includes('/blog-db'));
	assert.equal(await stateOf('blog'), 'asks');
	// Not again for some time.
	assert.match(await inShop(FIND), /no such (object|container)/i);
	assert.equal(await dialog(), '');
});

test('a connection waits for the answer, and gets through', async () => {
	// Whoever chooses it again on the page wants to be asked again.
	await pick('blog', 'Never');
	await shows('blog', 'Never');
	await pick('blog', 'Asks first');
	await question('Let shop ask to use blog?');
	await press('Allow');
	await shows('blog', 'Asks first');
	const text = inShop(CONNECT);
	await question('Let shop use blog?');
	assert.match(await dialog(), new RegExp(`shop-dev wants to connect to port ${PORT} of this (PC|Mac)\\.`));
	await shot('access-port');
	// People read, and look something up.
	await sleep(15_000);
	assert.ok(await shop.page.$(DIALOG), 'the question has not waited for the person');
	await press('Allow for shop');
	assert.equal(await text, 'the posts');
	await shows('blog', 'Always');
	assert.match(await inShop(FIND), /blog-db/);
	assert.equal(await inShop('docker run --rm -v blog-data:/x alpine:3.20.5 cat /x/posts'), 'the posts');
	await shot('access-always');
});

test('taking it back counts at once, also for a question that is open', async () => {
	await pick('blog', 'Never');
	await shows('blog', 'Never');
	assert.match(await inShop(FIND), /no such (object|container)/i);
	await sleep(1500);
	assert.equal(await inShop(CONNECT), 'refused');
	await pick('blog', 'Asks first');
	await question('Let shop ask to use blog?');
	await press('Allow');
	await shows('blog', 'Asks first');

	const found = inShop('docker run --rm -v blog-data:/x alpine:3.20.5 cat /x/posts');
	await question('Let shop use blog?');
	assert.match(await dialog(), /docker run.* in shop-dev wants the volume blog-data/);
	await shot('access-volume');
	await pick('blog', 'Never');
	await isGone();
	assert.match(await found, /"blog-data" is already in use by another environment/);
	assert.equal(await stateOf('blog'), 'never');
});

test('a program that gives up takes its question along', async () => {
	await pick('blog', 'Asks first');
	await question('Let shop ask to use blog?');
	await press('Allow');
	await shows('blog', 'Asks first');
	const gone = inShop(`timeout 8 ${CONNECT}`);
	await question('Let shop use blog?');
	await gone;
	await isGone();
	assert.equal(await stateOf('blog'), 'asks');
});

test('after another name, the question comes again with it', async () => {
	const found = inShop(FIND);
	await question('Let shop use blog?');
	const renamed = engine(async () => { for await (const _ of await globalThis.testEngine.cauldron.environments.rename('blog', 'notes')); });
	await question('Let shop use notes?');
	await renamed;
	assert.equal(await stateOf('notes'), 'asks');
	await shot('access-renamed');
	await press('Allow for shop');
	assert.match(await found, /blog-db/);
	assert.equal(await stateOf('notes'), 'always');
	assert.deepEqual(home.requests.filter(url => !/^(https?|wss?):\/\/([\w-]+\.)*(localhost|127\.0\.0\.1)[:/]|^(blob|data|chrome|about)/.test(url)), []);
});
