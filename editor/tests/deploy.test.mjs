// The end of a working day: somebody pushes an image to a registry that wants a login, and other machines pull it. They
// sign in once, in the window of Cauldron or with `docker login`, and no container ever sees the login. A private image
// belongs to the project that has pulled it. With the real machine, and with registries on this PC under invented
// names. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { FakeRegistry } from '../../machine/test/images/registry.ts';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
/** Names under `.test` lead nowhere, so nothing here can reach a real registry. One hands out tokens, one does not. */
const [WORK, SHED] = ['registry.test', 'shed.test'];
const [PASSWORD, OTHER] = ['invented-token-4721', 'invented-token-4722'];
const SECRETS = [PASSWORD, OTHER, ...[PASSWORD, OTHER].map(secret => Buffer.from(`ada:${secret}`).toString('base64'))];
const OWN = 'dev:\n  image: alpine:3.20.5\n';
const TOOLS = 'PATH=$PATH:/opt/cauldron/bin';

const ends = [];
let editor, work, shed;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(String(error.message).slice(0, 3000), work.requests.slice(-8));
		throw error;
	}
});

const engine = (body, ...args) => editor.page.evaluate(body, ...args);
/** Everything that a script prints, also if it fails. */
const inside = container => async script => (await editor.exec(container, `${TOOLS}; exec 2>&1; ${script}\necho "ended $?"`)).trim();
const [inShop, inEvil] = [inside('shop-dev'), inside('evil-dev')];
const DIALOG = '.cauldron-dialog';
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
const noQuestion = async () => assert.equal(await editor.page.$(DIALOG), null);
/** For their first half second, the buttons do nothing. */
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
/** Starts something that has to wait for an answer. `end` returns what it has printed. */
async function begin(container, script) {
	const file = `/tmp/said-${Math.random().toString(36).slice(2)}`;
	await inside(container)(`(sh -c '${script}' > ${file} 2>&1 < /dev/null; echo "ended $?" >> ${file}) > /dev/null 2>&1 &`);
	return () => until(`the end of ${script}`, async () => (/^[^]*ended \d+(?=\nended 0$)/.exec(await inside(container)(`cat ${file}`)) ?? [])[0], 60_000);
}
const runs = name => until(`${name} to run`, () => engine(async name => (await globalThis.testEngine.docker.containers.inspect(name)).State.Running, name), PATIENCE / 2);
const hasNoSecret = (text, what) => { for (const secret of SECRETS) assert.ok(!text.includes(secret), `${what} has shown ${secret}`); };
const build = (name, from, does) => `mkdir -p /tmp/image && printf 'FROM ${from}\\nRUN ${does}\\n' > /tmp/image/Dockerfile && docker build -q --pull -t ${name} /tmp/image`;

before(async () => {
	const t = { after: end => ends.push(end) };
	[work, shed] = [await FakeRegistry.start(t), await FakeRegistry.start(t)];
	Object.assign(work, { access: 'token', isStrict: true, user: { name: 'ada', password: PASSWORD } });
	Object.assign(shed, { access: 'basic', isStrict: true, user: { name: 'ada', password: OTHER } });
	editor = await openPage({ address: '', server: { registries: { [WORK]: `http://${work.host}`, [SHED]: `http://${shed.host}` } } });
	await editor.exec('', '').catch(() => {});
	for (const name of ['shop', 'evil']) {
		await engine(async (name, own) => {
			const { docker, cauldron } = globalThis.testEngine;
			await docker.volumes.create({ Name: name });
			await cauldron.files.write({ volume: name }, '/.cauldron', new TextEncoder().encode(own));
			void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: name } })); })();
		}, name, OWN);
		await runs(`${name}-dev`);
	}
});
after(async () => {
	await editor?.close();
	for (const end of ends) end();
});

test('the first push asks for a login in the window of Cauldron', async () => {
	assert.match(await inShop(build(`${WORK}/acme/shop:1`, 'alpine:3.20.5', 'echo made=in-shop > /made')), /ended 0$/);
	const push = await begin('shop-dev', `docker push ${WORK}/acme/shop:1`);
	await question(`Sign in to ${WORK}`);
	assert.match(await editor.text(DIALOG), /docker push.* in shop-dev/);
	await shot('registry-sign-in');
	const [account, secret] = await until('the fields', async () => { const fields = await editor.page.$$(`${DIALOG} input:enabled`); return fields.length === 2 && fields; });
	await account.type('ada');
	await secret.type('wrong');
	await press('Sign In');
	await until('what is wrong', async () => /not accept/i.test(await editor.text(DIALOG)));
	assert.ok(!work.tags.has('acme/shop:1'));
	await editor.page.keyboard.type(PASSWORD);
	await editor.page.keyboard.press('Enter');
	const said = await push();
	assert.match(said, /1: digest: sha256:[^]*ended 0$/);
	assert.ok(work.tags.has('acme/shop:1'));
});

test('after that, the project pushes and pulls without a question', async () => {
	assert.match(await inShop(build(`${WORK}/acme/shop:2`, 'alpine:3.20.5', 'echo made=again > /made')), /ended 0$/);
	assert.match(await inShop(`docker push ${WORK}/acme/shop:2`), /2: digest: [^]*ended 0$/);
	assert.match(await inShop(`docker rmi ${WORK}/acme/shop:1; docker run --rm ${WORK}/acme/shop:1 cat /made`), /Downloaded newer image[^]*^made=in-shop$/m);
	await noQuestion();
});

test('a stranger does not get the private image, neither by its name nor from what is there already', async () => {
	const pull = await begin('evil-dev', `docker run --rm ${WORK}/acme/shop:1 cat /made`);
	await question(`Pull acme/shop from ${WORK} as ada?`);
	assert.match(await editor.text(DIALOG), /docker run [^]* in evil-dev asks/);
	await shot('registry-stranger');
	await press('No');
	const said = await pull();
	assert.match(said, /not allowed/);
	assert.doesNotMatch(said, /made=/);
	assert.match(await inEvil(`docker image inspect ${WORK}/acme/shop:1`), /No such image/);
	const digest = work.tags.get('acme/shop:1');
	const byDigest = await begin('evil-dev', `docker run --rm ${WORK}/acme/shop@${digest} cat /made`);
	await question(`Pull acme/shop from ${WORK} as ada?`);
	await press('No');
	assert.doesNotMatch(await byDigest(), /made=/);
	// The same request works in the project that may do it.
	assert.match(await inShop(`docker run --rm ${WORK}/acme/shop@${digest} cat /made`), /^made=in-shop$/m);
});

test('docker login leaves the password with Cauldron, and docker keeps a word for it', async () => {
	assert.match(await inShop(`echo wrong | docker login ${SHED} -u ada --password-stdin`), /unauthorized[^]*ended 1$/i);
	const said = await inShop(`echo ${OTHER} | docker login ${SHED} -u ada --password-stdin`);
	assert.match(said, /Login Succeeded[^]*ended 0$/);
	assert.doesNotMatch(said, /unencrypted/);
	const config = await inShop('cat ~/.docker/config.json');
	assert.match(config, /kept-by-cauldron/);
	hasNoSecret(config, 'the configuration of docker');
	assert.match(await inShop(`docker tag ${WORK}/acme/shop:2 ${SHED}/tools:1 && docker push ${SHED}/tools:1`), /1: digest: [^]*ended 0$/);
	await noQuestion();
	// Somebody who copies the word has nothing.
	const evil = await begin('evil-dev', `mkdir -p ~/.docker; echo "$0" > ~/.docker/config.json; docker pull ${SHED}/tools:1`.replace('$0', config.replace(/\nended 0$/, '').replace(/\s+/g, ' ').replaceAll('"', '\\"')));
	await question(`Pull tools from ${SHED} as ada?`);
	await press('No');
	assert.match(await evil(), /not allowed/);
});

test('builds and Compose use the same login', async () => {
	assert.match(await inShop(`docker rmi -f ${WORK}/acme/shop:1; ${build('top', `${WORK}/acme/shop:1`, 'cat /made')} && docker run --rm top cat /made`), /^made=in-shop$/m);
	const compose = `services:\\n  api:\\n    image: ${SHED}/tools:1\\n    command: cat /made\\n`;
	assert.match(await inShop(`docker rmi -f ${SHED}/tools:1; mkdir -p /tmp/up && cd /tmp/up && printf '${compose}' > compose.yaml && docker compose up`), /made=again[^]*ended 0$/);
	await noQuestion();
});

test('no container has seen a login, and after a reload it is still there', async () => {
	for (const run of [inShop, inEvil]) {
		assert.match(await run(`grep -rlF ${SECRETS.map(secret => `-e ${secret.slice(0, -1)}`).join(' ')} /workspaces /root /etc /tmp /var 2>/dev/null; true`), /^ended 0$/);
		// The shell that looks has a part of the words in its own command line.
		hasNoSecret(await run('cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline | tr "\\0" " "'), 'a program');
	}
	hasNoSecret(await engine(async () => {
		const { docker, cauldron } = globalThis.testEngine;
		const all = await docker.containers.list({ all: true });
		return JSON.stringify([await Promise.all(all.map(({ Id }) => docker.containers.inspect(Id))), await docker.images.list(), await cauldron.logins.list()]);
	}), 'a list');
	await editor.reload();
	await editor.exec('', '').catch(() => {});
	await until('the project', () => inShop('true').then(() => true), PATIENCE / 2);
	assert.match(await inShop(`docker push ${WORK}/acme/shop:2`), /2: digest: [^]*ended 0$/);
	await noQuestion();
});
