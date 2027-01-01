// Somebody signs in in an agent, in one project, and only has to say yes in the next one. The container only has the
// name of the file with the login. With the real machine, and a stand-in for Claude Code that keeps its login as the
// real one does: in a new file with a rename. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
const IMAGE = 'node:24-alpine';
const DIALOG = '.cauldron-dialog';
const LOGIN = '.claude/.credentials.json';
/** `claude login NAME` signs in. Without that, it says who somebody is. */
const CLAUDE = `#!/usr/bin/env node
const fs = require('fs'), file = process.env.HOME + '/${LOGIN}';
if (process.argv[2] === 'login') {
	fs.mkdirSync(process.env.HOME + '/.claude', { recursive: true });
	fs.writeFileSync(file + '.new', JSON.stringify({ secret: process.argv[3] }), { mode: 0o600 });
	fs.renameSync(file + '.new', file);
}
let login = 'nobody';
try { login = JSON.parse(fs.readFileSync(file, 'utf8')).secret; } catch {}
console.log('signed in as ' + login);
`;

let editor;
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(String(error.message).slice(0, 2000), await editor.text(DIALOG).catch(() => ''));
		throw error;
	}
});
const engine = (body, ...args) => editor.page.evaluate(body, ...args);
/** As the user of the container. */
const inside = async (container, script) => (await editor.exec(container, `export PATH=$PATH:/opt/cauldron/bin; exec 2>&1; ${script}\necho "ended $?"`)).trim();
/** The Agent panel also asks for the shared login before the program starts. */
const launch = async (container, script) => {
	await engine(container => globalThis.testEngine.cauldron.logins.prepareProgram('claude', container), container);
	return inside(container, script);
};
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
const running = name => until(`${name} to run`, () => engine(async name => {
	const { State } = await globalThis.testEngine.docker.containers.inspect(name).catch(() => ({ State: {} }));
	return State.Running;
}, name), PATIENCE / 2);

before(async () => {
	editor = await openPage({ address: '' });
	// This makes `testEngine`.
	await editor.exec('', '').catch(() => {});
	for (const [name, user] of [['shop', 'node'], ['blog', 'root'], ['docs', 'node']]) {
		await engine(async (name, own) => {
			const { docker, cauldron } = globalThis.testEngine;
			await docker.volumes.create({ Name: name });
			await cauldron.files.write({ volume: name }, '/.cauldron', new TextEncoder().encode(own));
			void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: name } })); })();
		}, name, `dev:\n  image: ${IMAGE}\n  user: ${user}\n`);
		await running(`${name}-dev`);
		await engine((container, text) => globalThis.testEngine.cauldron.files.write({ container }, '/usr/local/bin/claude', new TextEncoder().encode(text), { mode: 0o755 }), `${name}-dev`, CLAUDE);
	}
});
after(() => editor?.close());

test('somebody signs in in the first project, and nobody asks them anything', async () => {
	assert.match(await inside('shop-dev', 'docker ps'), /shop-dev[^]*ended 0$/);
	assert.equal(await launch('shop-dev', 'id -un; claude'), 'node\nsigned in as nobody\nended 0');
	assert.equal(await launch('shop-dev', 'claude login token-1; ls -A ~/.claude; stat -c "%U %a" ~/.claude'), `signed in as token-1\n.credentials.json\nnode 700\nended 0`);
	assert.equal(await launch('shop-dev', 'claude'), 'signed in as token-1\nended 0');
	assert.equal(await editor.page.$(DIALOG), null);
});

test('the next project gets it after one question, also for another user', async () => {
	const started = launch('blog-dev', 'claude');
	await question('Use your login for Claude Code in blog, too?');
	assert.match(await editor.text(DIALOG), /Claude Code in blog-dev asks\.Signed in from shop\./);
	assert.doesNotMatch(await editor.text(DIALOG), /Allow Once/);
	await shot('program-login');
	await press('Allow for blog');
	assert.equal(await started, 'signed in as token-1\nended 0');
	assert.equal(await launch('blog-dev', 'claude; cat ~/.claude.json'), 'signed in as token-1\n{"hasCompletedOnboarding":true}\nended 0');
	// It renews its login there, and the first project has the new one.
	await launch('blog-dev', 'claude login token-2');
	assert.equal(await launch('shop-dev', 'claude'), 'signed in as token-2\nended 0');
});

test('after a no, somebody signs in for this project alone', async () => {
	const started = launch('docs-dev', 'claude');
	await question('Use your login for Claude Code in docs, too?');
	assert.doesNotMatch(await inside('docs-dev', `cat ~/${LOGIN}`), /token/);
	await press('No');
	assert.equal(await started, 'signed in as nobody\nended 0');
	assert.equal(await inside('docs-dev', 'claude login token-3'), 'signed in as token-3\nended 0');
	assert.equal(await launch('docs-dev', 'claude'), 'signed in as token-3\nended 0');
	assert.equal(await launch('shop-dev', 'claude'), 'signed in as token-2\nended 0');
});

test('the login is in no image, and still there after a new start', async () => {
	await engine(() => globalThis.testEngine.docker.containers.restart('shop-dev'));
	await running('shop-dev');
	assert.equal(await launch('shop-dev', 'claude'), 'signed in as token-2\nended 0');
	const other = `docker commit shop-dev copy > /dev/null && docker run --rm --entrypoint sh copy -c 'ls -A /home/node/.claude; cat /home/node/${LOGIN}'`;
	assert.doesNotMatch(await inside('shop-dev', other), /token/);
	assert.doesNotMatch(await inside('shop-dev', 'docker inspect shop-dev'), /token-/);
	// A container that the project starts does not have it.
	assert.doesNotMatch(await inside('shop-dev', `docker run --rm ${IMAGE} cat /root/${LOGIN}`), /token/);
});
