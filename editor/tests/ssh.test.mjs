// Somebody pushes with SSH. The key stays with Cauldron: programs in the container only get signatures, for the server
// that somebody has allowed, and no other project gets any. With the real machine, and with OpenSSH's own server in a
// container. Build the page first: npm run build:page. All keys are made here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
/** It has Git, and OpenSSH with its server. */
const IMAGE = 'alpine/git:v2.47.2';
const SERVER = 'ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key && passwd -u root; mkdir -p /root/.ssh && git init -q --bare -b main /srv/shop.git && exec /usr/sbin/sshd -De -o PermitRootLogin=prohibit-password';
const service = name => `  ${name}:\n    image: ${IMAGE}\n    entrypoint: ['sh', '-c']\n    command: ['${SERVER}']\n    stop_signal: KILL\n`;
const OWN = `dev:\n  image: ${IMAGE}\nservices:\n${service('git')}${service('other')}`;
const DIALOG = '.cauldron-dialog';

let editor;
/** What the last program has printed until now, for when something goes wrong. */
let said = async () => '';
const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, body) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await body();
	} catch (error) {
		await shot(`failed-${name.replaceAll(/\W+/g, '-')}`);
		console.log(String(error.message).slice(0, 3000), await editor.text(DIALOG).catch(() => ''), await said().catch(String));
		throw error;
	}
});

const engine = (body, ...args) => editor.page.evaluate(body, ...args);
/** Everything that a script prints, also if it fails. As in a terminal of the project. */
const inside = container => async script => (await editor.exec(container, `export PATH=$PATH:/opt/cauldron/bin; exec 2>&1; ${script}\necho "ended $?"`)).trim();
const [inShop, inEvil, inGit, inOther] = ['shop-dev', 'evil-dev', 'shop-git-1', 'shop-other-1'].map(inside);
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
const noQuestion = async () => assert.equal(await editor.page.$(DIALOG), null);
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
/** Starts something that has to wait for an answer. `end` returns what it has printed. */
async function begin(container, script) {
	const file = `/tmp/said-${Math.random().toString(36).slice(2)}`;
	await engine(async (container, path, text) => globalThis.testEngine.cauldron.files.write({ container }, path, new TextEncoder().encode(text)), container, `${file}.sh`, script);
	await inside(container)(`(sh ${file}.sh > ${file} 2>&1 < /dev/null; echo "ended $?" >> ${file}) > /dev/null 2>&1 &`);
	said = () => inside(container)(`cat ${file}; ps`);
	return () => until(`the end of ${script}`, async () => (/^[^]*ended \d+(?=\nended 0$)/.exec(await inside(container)(`cat ${file}`)) ?? [])[0], 60_000);
}
const runs = name => until(`${name} to run`, () => engine(async name => (await globalThis.testEngine.docker.containers.inspect(name)).State.Running, name), PATIENCE / 2);
const keys = () => engine(async () => (await globalThis.testEngine.cauldron.logins.list()).logins.filter(({ kind }) => kind === 'ssh'));
/** The server knows this key from now on. */
const accept = (server, text) => server(`echo '${text}' >> /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys`);
const TRUST = '-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o PasswordAuthentication=no';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-ssh-'));
before(async () => {
	editor = await openPage({ address: '' });
	await editor.exec('', '').catch(() => {});
	for (const [name, own] of [['shop', OWN], ['evil', `dev:\n  image: ${IMAGE}\n`]]) {
		await engine(async (name, own) => {
			const { docker, cauldron } = globalThis.testEngine;
			await docker.volumes.create({ Name: name });
			await cauldron.files.write({ volume: name }, '/.cauldron', new TextEncoder().encode(own));
			void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: name } })); })();
		}, name, own);
		await runs(`${name}-dev`);
	}
	for (const name of ['git', 'other']) await runs(`shop-${name}-1`);
	for (const inServer of [inGit, inOther]) await until('sshd', async () => (await inServer('nc -z 127.0.0.1 22')).endsWith('ended 0'), 60_000);
});
after(async () => {
	await editor?.close();
	fs.rmSync(folder, { recursive: true, force: true });
});

test('somebody who has no key makes one for the first push', async () => {
	assert.match(await inShop(`ssh -V; echo "$SSH_AUTH_SOCK"; ssh-add -L`), /OpenSSH_\d+[^]*\/run\/cauldron-ssh\.sock\nThe agent has no identities\./);
	const push = await begin('shop-dev', `git config --global user.email ada@example.test; git config --global user.name Ada
mkdir -p /tmp/work && cd /tmp/work && git init -q -b main && echo one > one && git add one && git commit -qm One
GIT_SSH_COMMAND='ssh ${process.env.VERBOSE ? '-vvv ' : ''}${TRUST}' git push root@git:/srv/shop.git main`);
	await question('This server wants an SSH key');
	assert.match(await editor.text(DIALOG), /git push .*needs one for ssh root@git git-receive-pack '\/srv\/shop\.git' in shop-dev/);
	await shot('ssh-no-key');
	await press('Create Key');
	await question('to the server');
	const [key] = await keys();
	assert.ok((await editor.text(DIALOG)).replaceAll(/\s/g, '').includes(key.key.text.replaceAll(/\s/g, '')));
	await shot('ssh-public-key');
	await accept(inGit, key.key.text);
	await press('Allow for shop');
	assert.match(await push(), /new branch\]\s+main -> main[^]*ended 0$/);
	assert.match(await inGit('git --git-dir=/srv/shop.git log --format=%s main'), /^One$/m);
});

test('after that, nobody is asked for this server, and the key is nowhere in the container', async () => {
	assert.match(await inShop(`cd /tmp/work && echo two > two && git add two && git commit -qm Two && GIT_SSH_COMMAND='ssh ${TRUST}' git push root@git:/srv/shop.git main`), /main -> main[^]*ended 0$/);
	await noQuestion();
	const [key] = await keys();
	assert.equal((await inShop('ssh-add -L')).split('\n')[0], key.key.text);
	assert.match(await inShop(`ls -A ~/.ssh; grep -rl 'PRIVATE KEY' ~ /tmp /run 2>/dev/null; true`), /^known_hosts\nended 0$/);
	assert.ok(!JSON.stringify(key).includes('"d"'), 'the page does not get it either');
});

test('another server is another question', async () => {
	const [key] = await keys();
	await accept(inOther, key.key.text);
	const ssh = await begin('shop-dev', `ssh ${TRUST} root@other hostname`);
	await question('Sign in to an unknown server with your SSH key cauldron?');
	await shot('ssh-other-server');
	const [, shown] = /(SHA256:[\w+/]+)/.exec(await editor.text(DIALOG));
	assert.ok((await inOther('for key in /etc/ssh/*.pub; do ssh-keygen -lf $key; done')).includes(shown));
	await press('No');
	assert.match(await ssh(), /Permission denied[^]*ended 255$/);
	const again = await begin('shop-dev', `ssh ${TRUST} root@other echo signed in`);
	await question('Sign in to an unknown server');
	await press('Allow Once');
	assert.match(await again(), /^signed in$[^]*ended 0$/m);
	const third = await begin('shop-dev', `ssh ${TRUST} root@other echo signed in`);
	await question('Sign in to an unknown server');
	await press('No');
	assert.match(await third(), /ended 255$/);
});

test('a server that gets in between has no use for a signature', async () => {
	// The program says that it goes to `git`, and is connected with `other`. OpenSSH's own client does not care here,
	// and the agent does not believe it.
	const [key] = await keys();
	const ssh = await begin('shop-dev', `ssh ${TRUST} -o UserKnownHostsFile=/dev/null -o HostKeyAlias=git -o HostName=other root@git hostname`);
	await question('Sign in to an unknown server');
	await press('No');
	assert.match(await ssh(), /ended 255$/);
	assert.equal(key.permissions.length, 1);
});

test('a commit can be signed, after one question', async () => {
	const commit = await begin('shop-dev', `cd /tmp/work; ssh-add -L > /tmp/key.pub; git config gpg.format ssh; git config user.signingkey /tmp/key.pub
echo three > three && git add three && git commit -q -S -m Three
echo "ada@example.test $(cut -d' ' -f1,2 /tmp/key.pub)" > /tmp/allowed; git config gpg.ssh.allowedSignersFile /tmp/allowed; git verify-commit HEAD`);
	await question('Sign something with your SSH key cauldron?');
	await press('Allow for shop');
	assert.match(await commit(), /Good "git" signature for ada@example\.test[^]*ended 0$/);
	// It is not for other things.
	assert.match(await inShop('echo hello > /tmp/file; ssh-keygen -Y sign -n file -f /tmp/key.pub /tmp/file'), /ended 255$/);
	await noQuestion();
});

test('another project has none of it', async () => {
	assert.match(await inEvil('ssh-add -L'), /The agent has no identities\.\nended 1$/);
	const [key] = await keys();
	// It knows the public half, for example from GitHub, and asks for a signature with it.
	const sign = await begin('evil-dev', `echo '${key.key.text}' > /tmp/key.pub; echo hello > /tmp/file; ssh-keygen -Y sign -n git -f /tmp/key.pub /tmp/file`);
	await question('Sign something with your SSH key cauldron?');
	assert.match(await editor.text(DIALOG), /in evil-dev/);
	await press('No');
	assert.match(await sign(), /ended 255$/);
	// A container that the project starts has no agent.
	assert.match(await inShop(`docker run --rm --entrypoint sh ${IMAGE} -c 'echo "socket: $SSH_AUTH_SOCK"; ls /run/cauldron-ssh.sock'`), /^socket: $[^]*No such file[^]*ended 1$/m);
});

test('somebody can bring the key that they have', async () => {
	execFileSync('ssh-keygen', ['-q', '-t', 'ecdsa', '-N', '', '-C', 'ada@laptop', '-f', path.join(folder, 'key')]);
	void editor.command('cauldron.addSshKey').catch(() => {});
	await question('Add SSH key');
	await sleep(700);
	await (await editor.page.waitForSelector(`${DIALOG} button.link`)).click();
	const [name, secret] = await until('the fields', async () => { const fields = await editor.page.$$(`${DIALOG} input:enabled`); return fields.length === 2 && fields; });
	await name.evaluate(field => field.select());
	await name.type('laptop');
	await secret.type(fs.readFileSync(path.join(folder, 'key'), 'utf8').replaceAll('\n', ''));
	await press('Add');
	await question('to the server');
	await press('Done');
	const all = await keys();
	const added = all.find(({ name }) => name === 'laptop');
	assert.ok(added, `only ${all.map(({ name }) => name)}`);
	const [type, blob] = fs.readFileSync(path.join(folder, 'key.pub'), 'utf8').split(' ');
	assert.equal(added.key.text, `${type} ${blob} laptop`);
});
