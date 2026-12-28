// Somebody opens a project from a private repository, and pushes to it from Source Control and from the terminal. They
// sign in once, in the window of Cauldron, and neither Git nor anything else in the container ever sees the login. With
// the real machine, and with a Git server on this PC under an invented name. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { git, startGitServer } from '../../server/test/git-server.ts';
import { openPage, sleep, until } from './harness.mjs';
import * as nextTo from './next-to.mjs';

const PATIENCE = 240_000;
/** Names under `.test` lead nowhere, so nothing here can reach a real server. */
const HOST = 'git.test';
const SHOP = `https://${HOST}/acme/shop.git`;
const TOKEN = 'invented-token-4711';
const FOLDER = '/workspaces/shop';
/** Without a Git of its own, so Cauldron's is used. IMAGE=node:24-bookworm brings Debian's. */
const OWN = `dev:\n  image: ${process.env.IMAGE ?? 'alpine:3.20.5'}\n`;

const accounts = { ada: TOKEN };
let home, shop, server;
const shot = name => process.env.SHOTS && shop.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(shop.log.slice(-30).join('\n'), server.requests.slice(-10));
		throw error;
	}
});

before(async () => {
	// It is small, and the system empties this place by itself.
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-push-'));
	server = await startGitServer({ folder, accounts, realm: 'Git at work' });
	for (const name of ['shop', 'diary']) {
		await server.create(`acme/${name}.git`);
		const work = path.join(folder, `${name}-work`);
		fs.mkdirSync(work);
		fs.writeFileSync(path.join(work, '.cauldron'), OWN);
		fs.writeFileSync(path.join(work, 'README.md'), `# ${name}\n`);
		for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-qm', 'Begin'], ['push', '-q', path.join(folder, `acme/${name}.git`), 'main']]) await git(work, args);
	}
	home = shop = await openPage({ address: '', ...nextTo.options, server: { gitServers: { [HOST]: server.origin } } });
	await home.exec('', '').catch(() => {});
	await home.page.evaluate(git => {
		// It goes on without this client.
		void (async () => { for await (const _ of await globalThis.testEngine.cauldron.environments.create({ from: { git } })); })();
	}, SHOP);
});
after(async () => {
	await home?.close();
	server?.close();
	nextTo.close();
});

/** Terminals of the project have the last folder in PATH, and `docker exec` does not. */
const inShop = async script => (await home.exec('shop-dev', `PATH=$PATH:/opt/cauldron/bin; cd ${FOLDER} && ${script}`)).trim();
const DIALOG = '.cauldron-dialog';
const question = title => until(`the question "${title}"`, async () => (await shop.text(`${DIALOG} h2`)).includes(title), 60_000);
const noQuestion = async () => assert.equal(await shop.page.$(DIALOG), null);
/** For their first half second, the buttons do nothing. */
const press = async label => { await sleep(600); await shop.clickInDialog(label); };
const commit = async subject => {
	await inShop(`echo '${subject}' >> README.md && git -c user.name=Ada -c user.email=ada@example.com commit -qam '${subject}'`);
	return subject;
};
/** Source Control has seen that there is something to push. */
const toPush = () => until('one commit to push', async () => (await shop.text('.statusbar')).includes('1↑'), 60_000);
const isOnServer = subject => until(`"${subject}" on the server`, async () => (await server.log('acme/shop.git')).startsWith(subject), 60_000);

test('a private repository asks for a login in the window of Cauldron', async () => {
	await question(`Sign in to ${HOST}`);
	assert.match(await shop.text(DIALOG), /git clone in shop needs it/);
	await shot('sign-in');
	const [account, secret] = await until('the fields', async () => { const fields = await shop.page.$$(`${DIALOG} input:enabled`); return fields.length === 2 && fields; });
	await account.type('ada');
	await secret.type('wrong');
	await press('Sign In');
	await until('what is wrong', async () => /not accept/i.test(await shop.text(DIALOG)));
	// The cursor is in the password, and what somebody types replaces it.
	await shop.page.keyboard.type(TOKEN);
	await shop.page.keyboard.press('Enter');
	await until('the project', async () => await inShop('git log -1 --format=%s') === 'Begin', PATIENCE / 2);
	if (!process.env.IMAGE) assert.match(await inShop('command -v git'), /^\/opt\/cauldron\//);
	assert.equal(await inShop('git config remote.origin.url'), SHOP);
});

test('the first push from Source Control is a question, and No is an answer', async () => {
	shop = await home.openWindow('?environment=shop');
	await nextTo.installNextTo(home, shop, 'shop-dev', true);
	await commit('First change');
	await shop.start('workbench.view.scm');
	await toPush();
	await shop.start('git.push');
	await question(`Push to ${HOST}/acme/shop as ada?`);
	assert.match(await shop.text(DIALOG), /git push.* in shop-dev/);
	await shot('push');
	await press('No');
	await until('what Git says', async () => /Git/.test(await shop.text('.monaco-dialog-box, .notifications-toasts')), 30_000);
	await shot('push-refused');
	assert.match(await server.log('acme/shop.git'), /^Begin/);
	await shop.page.keyboard.press('Escape');
});

test('after Allow, it pushes, and does not ask again', async () => {
	await shop.start('git.push');
	await question(`Push to ${HOST}/acme/shop as ada?`);
	await press('Allow for shop');
	await isOnServer('First change');
	assert.equal(server.requests.at(-1), 'POST /acme/shop.git/git-receive-pack ada');

	const second = await commit('Second change');
	await shop.start('git.push');
	await isOnServer(second);
	await noQuestion();
});

test('the terminal pushes in the same way', async () => {
	await commit('Third change');
	await shop.start('workbench.action.terminal.new');
	await shop.typeInTerminal('git push && echo "pu""shed"\r');
	await isOnServer('Third change');
	await until('its end', async () => (await shop.terminal()).includes('pushed'));
	await noQuestion();
	await shot('terminal');
});

test('nothing in the container has seen the login', async () => {
	const sent = await inShop('GIT_TRACE_CURL=1 git ls-remote 2>&1');
	assert.match(sent, /refs\/heads\/main/);
	assert.match(sent, /info\/refs/);
	assert.doesNotMatch(sent, /authorization/i);
	const basic = Buffer.from(`ada:${TOKEN}`).toString('base64');
	// The shell that looks has the words in its own command line, but not in its variables.
	assert.equal(await inShop(`cat /proc/[0-9]*/environ | grep -ac -e ${TOKEN} -e ${basic} || true`), '0');
	assert.equal(await inShop(`grep -rl -e ${TOKEN} -e ${basic} /workspaces /root /etc /tmp /var /run 2>/dev/null || true`), '');
	const settings = await home.page.evaluate(async () => JSON.stringify([await globalThis.testEngine.docker.containers.inspect('shop-dev'), await globalThis.testEngine.cauldron.logins.list()]));
	assert.ok(!settings.includes(TOKEN));
	assert.ok(settings.includes('"ada"'));
});

test('another repository on the same server is another question', async () => {
	await home.exec('shop-dev', `PATH=$PATH:/opt/cauldron/bin; (cd /tmp && git clone -q https://${HOST}/acme/diary.git > /tmp/said 2>&1; echo "ended $?" >> /tmp/said) > /dev/null 2>&1 &`);
	await question(`Read ${HOST}/acme/diary as ada?`);
	await press('No');
	const said = await until('its end', async () => { const text = await inShop('cat /tmp/said'); return text.includes('ended') && text; });
	assert.match(said, /not allowed/);
	assert.match(said, /ended 128/);
});

test('the question goes away with a killed git, and leaves nothing behind', async () => {
	const programs = () => inShop('ps -o pid,args | grep "[g]it" || true');
	await home.exec('shop-dev', `PATH=$PATH:/opt/cauldron/bin; (cd /tmp && exec git ls-remote https://${HOST}/acme/diary.git > /tmp/killed 2>&1) > /dev/null 2>&1 &`);
	await question(`Read ${HOST}/acme/diary as ada?`);
	const before = await programs();
	assert.match(before, /git ls-remote/);
	assert.match(before, /remote-http/);
	await inShop(`kill -9 $(ps -o pid,args | awk '/[g]it ls-remote/ { print $1; exit }')`);
	await until('no question', async () => await shop.page.$(DIALOG) === null, 10_000);
	await until('no programs of Git', async () => await programs() === '', 10_000);
});

test('after a reload, a push asks nobody', async () => {
	await shop.reload();
	await home.reload();
	await home.exec('', '').catch(() => {});
	await until('the project', () => inShop('true').then(() => true), PATIENCE / 2);
	const last = await commit('After a reload');
	await toPush();
	await shop.start('git.push');
	await isOnServer(last);
	await noQuestion();
	await shot('after-reload');
});

test('a token that the server does not take any more is replaced', async () => {
	accounts.ada = `${TOKEN}-new`;
	await commit('With a new token');
	await shop.start('git.push');
	await question(`Sign in to ${HOST}`);
	await shot('refused');
	await (await until('the field', async () => (await shop.page.$$(`${DIALOG} input:enabled`))[1])).type(accounts.ada);
	await press('Sign In');
	await isOnServer('With a new token');
});
