// What opens the logins, variables and files of the person: a password, a passkey, or a key that the browser keeps. This
// looks for them in the profile of the browser, as somebody would who has a copy of it. With the real machine, and with
// invented secrets. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const [VALUE, LINE, LATER] = ['invented-value-8812', 'aws_secret_access_key = INVENTED-8813', 'written-later-8814'];
const PASSWORD = 'correct horse 8815';
const DIALOG = '.cauldron-dialog';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-lock-'));
let editor, port;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(await editor.text(DIALOG).catch(() => ''), editor.log.slice(-30).join('\n'));
		throw error;
	}
});

const engine = (body, ...args) => editor.page.evaluate(body, ...args);
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
const noQuestion = async () => assert.equal(await editor.page.$(DIALOG), null);
const inApp = async script => (await editor.exec('app', script)).trim();
const isRunning = () => engine(async () => (await globalThis.testEngine.docker.containers.inspect('app')).State.Running);
const lock = () => engine(async () => { const { lock, protection } = await globalThis.testEngine.cauldron.logins.list(); return `${lock} ${protection?.kind ?? ''}`.trim(); });

async function open() {
	editor = await openPage({ address: '', profile, server: { port } });
	await connect();
}
const connect = async () => void await editor.exec('', '').catch(() => {});
const cookies = async () => (await editor.page.createCDPSession()).send('Network.getCookies').then(({ cookies }) => cookies.filter(({ name }) => name === '__Host-cauldron-key'));
/**
 * As the end of the browser does it, unless it goes on where it was, as this one does. Without a page, nobody puts the
 * cookie back.
 */
async function withoutCookie() {
	await editor.page.goto('about:blank');
	await editor.page.deleteCookie({ name: '__Host-cauldron-key', url: editor.server.origin, secure: true, path: '/' });
	await editor.page.goto(`${editor.server.origin}/`);
	await editor.ready();
	await connect();
}

/** The files of the profile with one of these texts in them. */
function filesWith(...texts) {
	const found = [];
	for (const entry of fs.readdirSync(profile, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		const contents = fs.readFileSync(file);
		for (const text of texts) if (contents.includes(text)) found.push(`${text} in ${path.relative(profile, file)}`);
	}
	return found;
}

async function choose(what) {
	// The command ends with the dialog.
	void editor.command('cauldron.protectLogins').catch(() => {});
	await question('Protect logins');
	await editor.page.select(`${DIALOG} select`, what);
	await press('Choose');
}
async function type(...texts) {
	const fields = await until('the fields', async () => { const fields = await editor.page.$$(`${DIALOG} input:enabled`); return fields.length === texts.length && fields; });
	for (const [i, text] of texts.entries()) await fields[i].type(text);
}

before(async () => {
	port = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
	await open();
	await engine(async (value, line) => {
		const { cauldron, docker, person } = globalThis.testEngine;
		await person.logins.add({ kind: 'variable', name: 'STRIPE_KEY', secret: value });
		await cauldron.files.createFolder({ host: true }, '/root/.aws');
		await cauldron.files.write({ host: true }, '/root/.aws/credentials', new TextEncoder().encode(`[default]\n${line}\n`), { mode: 0o600 });
		const Image = 'alpine:3.20.5';
		for await (const { error } of await docker.images.pull(Image)) if (error) throw new Error(error);
		const { Id } = await docker.containers.create({
			name: 'app', Image, Cmd: ['sleep', '100000'], Env: ['STRIPE_KEY'], StopSignal: 'KILL',
			HostConfig: { Binds: ['/root/.aws:/root/.aws'], RestartPolicy: { Name: 'always' } },
		});
		await docker.containers.start(Id);
	}, VALUE, LINE);
	await until('app to run', isRunning, PATIENCE / 2);
});
after(async () => {
	await editor?.close();
	fs.rmSync(profile, { recursive: true, force: true });
});

test('somebody chooses a password, and the container that uses the files goes on', async () => {
	assert.equal(await lock(), 'none');
	assert.match(await inApp('cat /root/.aws/credentials'), /INVENTED-8813/);
	await choose('password');
	await question('Choose password');
	await type(PASSWORD, PASSWORD);
	await shot('lock-password');
	await press('Protect');
	await until('the lock', async () => await lock() === 'open password');
	await until('the end of the dialog', async () => !await editor.page.$(DIALOG));
	await inApp(`echo ${LATER} > /root/.aws/later && sync`);
	assert.match(await inApp('cat /root/.aws/*'), new RegExp(`INVENTED-8813\\n${LATER}`));
	assert.match(await inApp('tr "\\0" "\\n" < /proc/1/environ'), new RegExp(VALUE));
});

test('after a reload, nobody is asked', async () => {
	await editor.reload();
	await connect();
	await until('app to run', isRunning, PATIENCE / 2);
	await noQuestion();
	assert.equal(await lock(), 'open password');
});

test('a copy of the profile has nothing in it, and the browser asks once', async () => {
	await editor.close();
	assert.deepEqual(filesWith(VALUE, 'INVENTED-8813', LATER, PASSWORD), []);
	await open();
	await withoutCookie();
	await question('Unlock logins');
	assert.equal(await lock(), 'closed password');
	assert.equal(await isRunning(), false, 'it waits');
	await shot('lock-unlock');
	await type('wrong');
	await press('Unlock');
	await until('what is wrong', async () => /Wrong password/.test(await editor.text(DIALOG)));
	await editor.page.keyboard.type(PASSWORD);
	await editor.page.keyboard.press('Enter');
	await until('app to run', isRunning, PATIENCE / 2);
	assert.match(await inApp('cat /root/.aws/*; tr "\\0" "\\n" < /proc/1/environ'), new RegExp(`INVENTED-8813\\n${LATER}[^]*${VALUE}`));
	await noQuestion();
});

test('a passkey does the same', async () => {
	const session = await editor.page.createCDPSession();
	await session.send('WebAuthn.enable');
	await session.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } });
	await choose('passkey');
	await until('the lock', async () => await lock() === 'open passkey', 30_000);
	await withoutCookie();
	await question('Unlock logins');
	await shot('lock-passkey');
	await press('Use Passkey');
	await until('app to run', isRunning, PATIENCE / 2);
	assert.equal(await lock(), 'open passkey');
});

test('the browser keeps the key itself, and asks nobody', async () => {
	await choose('browser');
	await until('the end of the dialog', async () => !await editor.page.$(DIALOG));
	assert.equal(await lock(), 'open passkey', 'the key has to be on the disk first');
	await until('the lock', async () => await lock() === 'open browser', 90_000);
	const [{ value }] = await cookies();
	const key = value.split('.')[2];
	await editor.close();
	assert.deepEqual(filesWith(VALUE, 'INVENTED-8813', LATER, key, Buffer.from(key, 'base64')), []);
	await open();
	await until('app to run', isRunning, PATIENCE / 2);
	await noQuestion();
	assert.equal(await lock(), 'open browser');
});

test('a cookie that somebody deletes comes back while the window is open', async () => {
	const [{ value }] = await cookies();
	await editor.page.deleteCookie({ name: '__Host-cauldron-key', url: editor.server.origin, secure: true, path: '/' });
	await until('the cookie', async () => (await cookies())[0]?.value === value, 10_000);
	// An app on another port of this host can write one, too.
	await editor.page.evaluate(() => { document.cookie = '__Host-cauldron-key=stays.1.AAAA; Path=/; Secure'; });
	await until('the cookie', async () => (await cookies())[0]?.value === value, 10_000);
});

test('without the cookie, nothing is deleted without a word', async () => {
	const [{ value }] = await cookies();
	await withoutCookie();
	await question('The key to your logins is gone');
	await shot('lock-gone');
	await press('Not Now');
	assert.equal(await lock(), 'closed browser');
	// Somebody has found the old profile.
	await editor.page.goto('about:blank');
	await editor.page.setCookie({ name: '__Host-cauldron-key', value, url: editor.server.origin, secure: true, path: '/', sameSite: 'Strict', expires: Date.now() / 1000 + 1e6 });
	await editor.page.goto(`${editor.server.origin}/`);
	await editor.ready();
	await connect();
	await until('app to run', isRunning, PATIENCE / 2);
	assert.equal(await lock(), 'open browser');
});

test('and it all goes back to how it was', async () => {
	await choose('none');
	await until('no lock', async () => await lock() === 'none', 30_000);
	assert.match(await inApp('cat /root/.aws/*'), new RegExp(LATER));
	await editor.reload();
	await connect();
	await until('app to run', isRunning, PATIENCE / 2);
	assert.match(await inApp('cat /root/.aws/*'), new RegExp(LATER));
	await noQuestion();
	await editor.close();
	// This is what the lock is good for: `filesWith` does find them.
	assert.match(filesWith(VALUE, 'INVENTED-8813').join('\n'), /INVENTED-8813 in/);
	await open();
});
