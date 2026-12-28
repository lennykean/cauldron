// The page Logins and Secrets, as people get there and use it: from the menu of the gear, with the dialogs in the window
// of Cauldron, a project that uses what is there, and the lock. With the real machine, invented logins, and a Git server
// on this PC. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { git, startGitServer } from '../../server/test/git-server.ts';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const HOST = 'git.test';
const SHOP = `https://${HOST}/acme/shop.git`;
const [TOKEN, VALUE, NEXT_VALUE, LINE] = ['invented-token-7711', 'invented-value-7712', 'invented-value-7713', '//npm.test/:_authToken=invented-7714'];
const PASSWORD = 'correct horse 7715';
const OWN = 'dev:\n  image: alpine:3.20.5\n';
const DIALOG = '.cauldron-dialog';
/** The browser finds nothing but this PC, whatever a page wants. */
const ARGS = ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'];
/** And the server of the page would ask a closed port for these. */
const NOWHERE = Object.fromEntries(['github.com', 'gitlab.com'].map(name => [name, 'http://127.0.0.1:1']));

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-secrets-'));
let editor, server;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(await editor.text(DIALOG).catch(() => ''), await textOf().catch(() => ''), editor.log.slice(-20).join('\n'), server.requests.slice(-5));
		throw error;
	}
});

const engine = (body, ...args) => editor.page.evaluate(body, ...args);
const list = () => engine(async () => (await globalThis.testEngine.cauldron.logins.list()).logins);
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
const noQuestion = () => until('the end of the dialog', async () => !await editor.page.$(DIALOG));
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
const fields = count => until('the fields', async () => { const found = await editor.page.$$(`${DIALOG} .field input:enabled:not([hidden])`); return found.length === count && found; });
const inShop = async script => (await editor.exec('shop-dev', `export PATH=$PATH:/opt/cauldron/bin; ${script}`)).trim();

const view = () => editor.webview('logins', 60_000);
const textOf = async () => (await view()).evaluate(() => document.body.innerText);
/** Its line, as `name | what it is | who | last used`. */
const line = async name => (await view()).evaluate(name => [...document.querySelectorAll('[aria-expanded]')].map(row => [...row.children].map(cell => cell.textContent).filter(Boolean)).find(([first]) => first === name)?.join(' | '), name);
const lineSays = (name, pattern) => until(`"${name}" to say ${pattern}`, async () => pattern.test(await line(name) ?? ''), 30_000);
const noLine = name => until(`no line "${name}"`, async () => await line(name) === undefined, 30_000);
const click = (label, selector = 'button') => until(`"${label}" on the page`, async () => (await view()).evaluate((selector, label) => {
	const button = [...document.querySelectorAll(selector)].find(button => button.getAttribute('aria-label') === label || button.textContent.trim() === label);
	button?.click();
	return !!button;
}, selector, label), 30_000);
/** Opens one line, and closes the others. */
const open = name => until(`"${name}" to be open`, async () => (await view()).evaluate(name => {
	const rows = [...document.querySelectorAll('[aria-expanded]')];
	const wrong = rows.filter(row => (row.children[1].textContent === name) !== (row.getAttribute('aria-expanded') === 'true'));
	for (const row of wrong) row.click();
	return rows.length > 0 && !wrong.length;
}, name));
const add = async kind => { await click('Add'); await click(kind, '[role=menuitem]'); };
const paste = text => engine(text => {
	const clipboardData = new DataTransfer();
	clipboardData.setData('text', text);
	document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);

before(async () => {
	server = await startGitServer({ folder, accounts: { ada: TOKEN }, realm: 'Git at work' });
	await server.create('acme/shop.git');
	const work = path.join(folder, 'work');
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(work, '.cauldron'), OWN);
	for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-qm', 'Begin'], ['push', '-q', path.join(folder, 'acme/shop.git'), 'main']]) await git(work, args);
	editor = await openPage({ address: '', args: ARGS, server: { gitServers: { ...NOWHERE, [HOST]: server.origin } } });
	await editor.exec('', '').catch(() => {});
});
after(async () => {
	await editor?.close();
	server?.close();
	fs.rmSync(folder, { recursive: true, force: true });
});

test('the menu of the gear leads to the page', async () => {
	const gear = await editor.page.waitForSelector('.activitybar [aria-label="Manage"], .activitybar .codicon-settings-view-bar-icon');
	await gear.click();
	const item = await until('the menu', async () => {
		for (const item of await editor.page.$$('.monaco-menu .action-label')) if (await item.evaluate(e => e.textContent) === 'Logins and Secrets') return item;
	});
	await shot('secrets-gear');
	await item.click();
	assert.match(await until('the page', async () => { const text = await textOf(); return text.includes('Files') && text; }), /Anyone with a copy of this browser profile can read them\./);
	await shot('secrets-empty');
});

test('somebody adds a login, before any project needs it', async () => {
	await add('Login…');
	await question('Add login');
	const [site, name, secret] = await fields(3);
	await site.type(`https://${HOST}`);
	await name.type('ada');
	await secret.type(TOKEN);
	await shot('secrets-add-login');
	await press('Add');
	await noQuestion();
	await lineSays(HOST, /^git\.test \| Git, as ada \| None \| Never$/);
	const [login] = await list();
	assert.deepEqual([login.site, login.name, login.permissions], [HOST, 'ada', []]);
});

test('somebody pastes a whole .env', async () => {
	await add('Variables…');
	await question('Add variable');
	const [name] = await fields(2);
	await name.focus();
	await paste(`# of the shop\nSTRIPE_KEY=${VALUE}\nMAIL_KEY=${VALUE}\n`);
	await question('Add 2 variables');
	assert.match(await editor.text(DIALOG), /STRIPE_KEY and MAIL_KEY/);
	assert.ok(!(await editor.text(DIALOG)).includes(VALUE));
	await shot('secrets-env');
	await press('Add 2 Variables');
	await noQuestion();
	await lineSays('STRIPE_KEY', /Secret \| None/);
	await lineSays('MAIL_KEY', /Secret \| None/);
});

test('somebody brings a file', async () => {
	fs.writeFileSync(path.join(folder, '.npmrc'), LINE);
	await add('File or Folder…');
	await question('Add file or folder');
	await sleep(700);
	const chooser = editor.page.waitForFileChooser();
	await editor.clickInDialog('Choose File…');
	await (await chooser).accept([path.join(folder, '.npmrc')]);
	await until('its name', async () => (await editor.text(DIALOG)).includes('.npmrcPath in Cauldron'));
	await shot('secrets-add-file');
	await press('Add');
	await noQuestion();
	await lineSays('~/.npmrc', new RegExp(`${LINE.length} B \\| None`));
	assert.equal(await engine(async () => new TextDecoder().decode(await globalThis.testEngine.cauldron.files.read({ host: true }, '/root/.npmrc'))), LINE);
});

test('a project that clones uses the login, and the page says so', async () => {
	await engine(git => void (async () => { for await (const _ of await globalThis.testEngine.person.environments.create({ from: { git } })); })(), SHOP);
	await until('shop to run', () => engine(async () => (await globalThis.testEngine.docker.containers.inspect('shop-dev')).State.Running), PATIENCE / 2);
	// Whoever chooses a repository has answered the question, but only for reading.
	await noQuestion();
	await lineSays(HOST, /\| shop \| (just now|\d+ s ago), by git clone in shop/);
	assert.deepEqual((await list()).find(({ site }) => site === HOST).permissions.map(({ at }) => at), [`${HOST}/acme/shop`]);
	await engine(async () => {
		const { person } = globalThis.testEngine;
		const { project } = await person.access.get('shop');
		for (const { id, kind } of (await person.logins.list()).logins) if (kind === 'variable') await person.logins.allow(id, project, { gives: true });
	});
	assert.equal(await inShop('echo $STRIPE_KEY'), VALUE);
	await lineSays('STRIPE_KEY', /\| shop \| just now/);
});

test('a new value reaches the project, which keeps its permission', async () => {
	await open('STRIPE_KEY');
	await click('Replace…');
	await question('Replace STRIPE_KEY');
	assert.match(await editor.text(DIALOG), /shop retains access\./);
	const [value] = await fields(1);
	await value.type(NEXT_VALUE);
	await press('Replace');
	await noQuestion();
	await until('the new value', async () => await inShop('echo $STRIPE_KEY') === NEXT_VALUE);
});

test('one click takes it back, and the project does not get it any more', async () => {
	await shot('secrets-open');
	await click('Revoke STRIPE_KEY for shop');
	await until('what it could have kept', async () => /Revoked\. Running programs of shop still have it, and others may have kept a copy/.test(await textOf()));
	await lineSays('STRIPE_KEY', /\| None \|/);
	await shot('secrets-taken-back');
	assert.equal(await inShop('echo "[$STRIPE_KEY]"'), '[]');
	assert.equal(await inShop('echo "[$MAIL_KEY]"'), `[${VALUE}]`, 'the other one stays');
});

test('a project leads to its page Access, and the file to the editor', async () => {
	await open(HOST);
	await click('shop');
	const access = await editor.webview('access', 30_000);
	await until('what shop may use', () => access.evaluate(() => document.body.innerText.includes('shop access')));
	await editor.start('cauldron.showLogins');
	await until('the same line, still open', async () => (await textOf()).includes('Read acme/shop as ada'));
	await open('~/.npmrc');
	await click('Open');
	await until('the file', async () => (await editor.text('.tab.active')).includes('.npmrc'), 30_000);
	await editor.start('cauldron.showLogins');
});

test('removing asks first, and then it is gone everywhere', async () => {
	await until('the page', textOf);
	await open(HOST);
	await click('Remove…');
	await question(`Remove the login for ${HOST} as ada?`);
	assert.match(await editor.text(DIALOG), /Used by shop\.[^]*still works until you delete it at git\.test/);
	await shot('secrets-remove');
	await press('Cancel');
	await noQuestion();
	assert.equal((await list()).filter(({ site }) => site === HOST).length, 1);
	await click('Remove…');
	await question('Remove the login');
	await press('Remove');
	await noLine(HOST);
	await open('~/.npmrc');
	await click('Remove…');
	await question('Delete ~/.npmrc?');
	await press('Delete');
	await noLine('~/.npmrc');
	assert.deepEqual((await list()).map(({ name }) => name).sort(), ['MAIL_KEY', 'STRIPE_KEY']);
	await assert.rejects(engine(() => globalThis.testEngine.cauldron.files.stat({ host: true }, '/root/.npmrc')));
});

test('the lock starts from here, and the page opens it again', async () => {
	await click('Protect…');
	await question('Protect logins');
	await editor.page.select(`${DIALOG} select`, 'password');
	await press('Choose');
	await question('Choose password');
	for (const field of await fields(2)) await field.type(PASSWORD);
	await press('Protect');
	await noQuestion();
	await until('the new sentence', async () => /Encrypted with your password/.test(await textOf()));

	// As after the end of the browser: the page has no key any more.
	const page = editor.page;
	await page.goto('about:blank');
	await page.deleteCookie({ name: '__Host-cauldron-key', url: editor.server.origin, secure: true, path: '/' });
	await page.goto(`${editor.server.origin}/`);
	await editor.ready();
	await editor.exec('', '').catch(() => {});
	// The project starts again by itself, and wants its variables.
	if (await editor.page.waitForSelector(DIALOG, { timeout: 15_000 }).catch(() => undefined)) await press('Not Now');
	await editor.start('cauldron.showLogins');
	await until('that it is locked', async () => /are locked[^]*Opens with your password/.test(await textOf()), 30_000);
	await shot('secrets-locked');
	await click('Unlock…');
	await question('Unlock logins');
	const [password] = await fields(1);
	// A program that needs something of theirs now waits for the same answer, without a question of its own.
	const read = engine(() => globalThis.testEngine.cauldron.files.stat({ host: true }, '/root').then(() => true));
	await sleep(1000);
	assert.equal((await editor.page.$$(DIALOG)).length, 1);
	await password.type(PASSWORD);
	await press('Unlock');
	await lineSays('MAIL_KEY', /Secret \| shop/);
	assert.equal(await read, true);
	await noQuestion();
});

test('no value was ever on the page, and nothing has left this PC', async () => {
	const html = await (await view()).evaluate(() => document.documentElement.outerHTML);
	for (const secret of [TOKEN, VALUE, NEXT_VALUE, 'invented-7714', PASSWORD]) assert.ok(!html.includes(secret), secret);
	const outside = editor.requests.filter(address => !/^(localhost|127\.0\.0\.1|.*\.localhost)$/.test(new URL(address).hostname));
	assert.deepEqual(outside, []);
});
