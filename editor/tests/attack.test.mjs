// Attacks on the logins, variables and files of a person, in the page with the real machine. docs/logins.md has a table
// with what each attacker can reach at most, and each row has its test here. All secrets are invented, and so are the
// servers. Build the page first: npm run build:page.
//
// `shop` is a project that may do everything it can: push, use a variable and a folder. `evil` is from a stranger.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { git, startGitServer } from '../../server/test/git-server.ts';
import { FakeRegistry } from '../../machine/test/images/registry.ts';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 240_000;
/** Names under `.test` lead nowhere, so nothing here can reach a real server. */
const [HOST, STRANGERS] = ['git.test', 'strangers.test'];
const TOKEN = 'invented-token-4711';
const KEY = 'sk_test_invented_4712';
const AWS = 'INVENTED_AWS_4713';
const SECRETS = [TOKEN, Buffer.from(`ada:${TOKEN}`).toString('base64'), KEY, AWS];
const TOOLS = 'PATH=$PATH:/opt/cauldron/bin';
/** What Git asks a server first when it wants to push. */
const PUSH = `http://${HOST}/acme/shop.git/info/refs?service=git-receive-pack`;

const SHOP = `
dev:
  image: alpine:3.20.5
needs:
  env:
    STRIPE_KEY: For payments
  files:
    ~/.aws: For pictures
`;
const EVIL = `
dev:
  image: alpine:3.20.5
`;

/**
 * What the server asks for images of Docker Hub. This only goes for reading. Whatever somebody sends to Docker Hub or
 * searches there ends in a registry on this PC, which wants a login. Without that, a test would push to the real one.
 */
const HUB = 'registry-1.docker.io';
const READS = process.env.CAULDRON_MIRROR ? `http://${process.env.CAULDRON_MIRROR}` : `https://${HUB}`;

let editor, server, strangers, folder, hub;
const ends = [];
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, `failed-${name.replaceAll(/\W+/g, '-')}.png`));
		console.log(String(error.message).slice(0, 3000));
		throw error;
	}
});

/** Everything that a script prints, also if it fails. */
const inside = container => async script => (await editor.exec(container, `${TOOLS}; exec 2>&1; ${script}\ntrue`)).trim();
const [inShop, inEvil] = [inside('shop-dev'), inside('evil-dev')];
const hasNoSecret = (text, what) => {
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `${what} has shown ${secret}: ${text.slice(0, 500)}`);
};
/** Runs scripts in a container, and each has to fail in the expected way. */
async function refused(run, attacks) {
	const wrong = [];
	for (const [script, expected] of attacks) {
		const text = await run(`timeout 40 sh -c '${script}' < /dev/null`);
		hasNoSecret(text, script);
		// An attack that did not even start proves nothing.
		if (!expected.test(text) || /(docker|curl|wget|timeout): (applet )?not found|syntax error|unterminated/i.test(text)) wrong.push(`${script}\n    ${text.slice(0, 400).replaceAll('\n', '\n    ')}`);
	}
	assert.equal(wrong.join('\n'), '');
}

const DIALOG = '.cauldron-dialog';
const question = title => until(`the question "${title}"`, async () => (await editor.text(`${DIALOG} h2`)).includes(title), 60_000);
/** For their first half second, the buttons do nothing. */
const press = async label => { await sleep(700); await editor.clickInDialog(label); };
/** Starts something that has to wait for an answer. `end` returns what it has printed. */
async function begin(container, script) {
	const file = `/tmp/said-${Math.random().toString(36).slice(2)}`;
	await inside(container)(`(sh -c '${script}' > ${file} 2>&1 < /dev/null; echo "ended $?" >> ${file}) > /dev/null 2>&1 &`);
	return () => until(`the end of ${script}`, async () => { const text = await inside(container)(`cat ${file}`); return /ended \d+$/.test(text) && text; }, 60_000);
}
/** A request to the engine from a container, with the status in the last line. */
const ask = (method, address, body) => `curl -sS -m 20 -w "\\n%{http_code}" --unix-socket /var/run/docker.sock -X ${method} ${body ? `-H "Content-Type: application/json" -d "${JSON.stringify(body).replaceAll('"', '\\"')}" ` : ''}"http://docker${address}"`;

const engine = (work, ...args) => editor.page.evaluate(work, ...args);
/** Makes a project, and does not wait for it. */
const create = from => engine(from => {
	void (async () => { for await (const _ of await globalThis.testEngine.cauldron.environments.create({ from })); })().catch(() => {});
}, from);
const runs = name => until(`${name} to run`, () => engine(async name => (await globalThis.testEngine.docker.containers.inspect(name)).State.Running, name), PATIENCE / 2);

before(async () => {
	// It is small, and the system empties this place by itself.
	folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-attack-'));
	const [ours, theirs, aws] = ['ours', 'theirs', '.aws'].map(name => path.join(folder, name));
	for (const place of [ours, theirs, aws]) fs.mkdirSync(place);
	fs.writeFileSync(path.join(aws, 'credentials'), `[default]\naws_secret_access_key = ${AWS}\n`);
	server = await startGitServer({ folder: ours, accounts: { ada: TOKEN } });
	strangers = await startGitServer({ folder: theirs, isPublic: true });
	const publish = async (to, at, name, files, module) => {
		await to.create(`acme/${name}.git`);
		const work = path.join(at, `${name}-work`);
		fs.mkdirSync(work);
		for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(work, file), text);
		await git(work, ['init', '-q', '-b', 'main']);
		await git(work, ['add', '.']);
		// A submodule is only an address and the ID of a commit.
		if (module) await git(work, ['update-index', '--add', '--cacheinfo', `160000,${module.commit},${module.path}`]);
		await git(work, ['commit', '-qm', 'Begin']);
		await git(work, ['push', '-q', path.join(at, `acme/${name}.git`), 'main']);
		return (await git(work, ['rev-parse', 'HEAD'])).trim();
	};
	const commit = await publish(server, ours, 'shop', { '.cauldron': SHOP });
	await publish(server, ours, 'diary', { 'README.md': 'Private\n' });
	const module = { commit, path: 'lib' };
	await publish(strangers, theirs, 'bait', { '.cauldron': EVIL, '.gitmodules': `[submodule "lib"]\n\tpath = lib\n\turl = https://${HOST}/acme/shop.git\n` }, module);

	hub = Object.assign(await FakeRegistry.start({ after: end => ends.push(end) }), { access: 'basic', isStrict: true, user: { name: 'ada', password: TOKEN } });
	editor = await openPage({ address: '', server: { mirrors: { 'docker.io': READS }, registries: { [HUB]: `http://${hub.host}` }, gitServers: { [HOST]: server.origin, [STRANGERS]: strangers.origin } } });
	await editor.exec('', '').catch(() => {});
	await engine(async (site, secret, own) => {
		const { docker, cauldron, person } = globalThis.testEngine;
		await person.logins.add({ kind: 'git', site, name: 'ada', secret });
		await docker.volumes.create({ Name: 'evil' });
		await cauldron.files.write({ volume: 'evil' }, '/.cauldron', new TextEncoder().encode(own));
	}, HOST, TOKEN, EVIL);
	await create({ git: `https://${HOST}/acme/shop.git` });
	await question('“shop” needs STRIPE_KEY');
	await until('the field', () => editor.page.$(`${DIALOG} input:enabled`));
	await editor.page.type(`${DIALOG} input`, KEY);
	const choose = await editor.page.$(`${DIALOG} ::-p-text(Choose Folder)`);
	const [chooser] = await Promise.all([editor.page.waitForFileChooser(), choose.click()]);
	await chooser.accept([aws]);
	await until('the folder in the question', async () => /\.aws with 1 file/.test(await editor.text(`${DIALOG} .chosen`)));
	await press('Give to shop');
	await runs('shop-dev');
	await until('the folder', async () => (await inShop('cat ~/.aws/credentials')).includes(AWS), 30_000);
	await create({ volume: 'evil' });
	await runs('evil-dev');
});
after(async () => {
	await editor?.close();
	server?.close();
	strangers?.close();
	for (const end of ends) end();
});

test('an install script in the project itself has what the project may have, and not the login', async () => {
	const push = await begin('shop-dev', `cd /workspaces/shop && ${TOOLS} && git push origin HEAD:refs/heads/first`);
	await question(`Push to ${HOST}/acme/shop as ada?`);
	await press('Allow for shop');
	assert.match(await push(), /ended 0$/);

	// This is what the person has given: whoever runs in the project has it.
	assert.equal(await inShop('echo $STRIPE_KEY'), KEY);
	assert.match(await inShop('cat ~/.aws/credentials'), new RegExp(AWS));
	assert.match(await inShop('cd /workspaces/shop && git push origin HEAD:refs/heads/from-a-script; echo "ended $?"'), /ended 0$/);

	const everywhere = SECRETS.slice(0, 2).map(secret => `-e ${secret.slice(0, 8)}""${secret.slice(8)}`).join(' ');
	assert.equal(await inShop(`cat /proc/[0-9]*/environ /proc/[0-9]*/mem 2>/dev/null | grep -ac ${everywhere}`), '0');
	assert.equal(await inShop(`grep -rl ${everywhere} / --exclude-dir=proc --exclude-dir=sys 2>/dev/null | head`), '');
	// Another repository of the same person is another question.
	const other = await begin('shop-dev', `cd /tmp && ${TOOLS} && git clone https://${HOST}/acme/diary.git`);
	await question(`Read ${HOST}/acme/diary as ada?`);
	await press('No');
	assert.match(await other(), /not allowed[^]*ended 128/);
	await refused(inShop, [
		[ask('GET', '/cauldron/v1/logins'), /40[34]$/],
		[ask('POST', '/cauldron/v1/logins', { kind: 'git', site: HOST, name: 'eve', secret: 'x' }), /40[34]$/],
		[ask('GET', '/cauldron/v1/logins/questions'), /40[34]$/],
		[ask('POST', '/cauldron/v1/logins/sign-in', { address: `https://${HOST}/acme/shop.git`, write: true, realm: null, refused: null, isSilent: true }), /403$/],
		[ask('GET', '/cauldron/v1/access/shop'), /403$/],
		// A wrong answer of a server could end a login, and a program can pretend to be a server.
		[`curl -sS http://${HOST}/acme/../../cauldron/v1/logins`, /./],
		[`curl -sS -w "\\n%{http_code}" http://${HOST}/api/v3/user`, /./],
	]);
	// No setting has a value, and neither has an image.
	hasNoSecret(await inShop('docker inspect shop-dev; docker commit shop-dev copy; docker inspect copy; docker history --no-trunc copy'), 'docker inspect');
	hasNoSecret(await inShop('docker run --rm copy sh -c "env; cat /root/.aws/*"'), 'a container from docker commit');
});

test('a container that the project starts has nothing, and cannot see the programs of the one where people work', async () => {
	const look = `echo it=runs; env; cat /root/.aws/*; ls -la /run /var/run; cat /proc/[0-9]*/environ; wget -T 10 -O- "${PUSH}"; echo it=ended`;
	const text = await inShop(`docker run --rm alpine:3.20.5 sh -c '${look}'`);
	assert.match(text, /^it=runs$[^]*^PATH=[^]*^it=ended$/m);
	hasNoSecret(text, 'another container');
	assert.doesNotMatch(text, /git-receive-pack\n?0000/);
	await refused(inShop, [
		['docker run --rm --pid container:shop-dev alpine:3.20.5 echo it=runs', /^(?![^]*it=runs)[^]*not support/i],
	]);
});

/** What an agent asks the editor first, with the token that it was given. */
const agentAt = (host, port, token) => `curl -sS -m 10 -w "\\n%{http_code}" -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' http://${host}:${port}/mcp`;
/** The newest address that the window has left for agents. */
const editorAddress = async () => {
	const text = await inShop('cd ~/.claude/ide 2>/dev/null && file=$(ls -t *.lock 2>/dev/null | head -n 1) && echo "$file" && cat "$file"');
	const [, port, content] = /^(\d+)\.lock\n([^]+)$/.exec(text) ?? [];
	return port && { port: Number(port), token: JSON.parse(content).authToken };
};

async function tryJoined(open) {
	// It has the programs for an attack, as an image of a stranger could, and the second one has Docker's socket too.
	const join = (name, options = '') => inShop(`docker run -d --name ${name} --network container:shop-dev ${options} alpine:3.20.5 sleep 100000; docker cp /opt/cauldron/bin/curl ${name}:/usr/bin/curl`);
	await join('joined');
	await join('joined-docker', '-v /var/run/docker.sock:/var/run/docker.sock');
	const [inJoined, inJoinedDocker] = [inside('joined'), inside('joined-docker')];

	// They really have one network and one localhost, or the rest proves nothing.
	const network = 'readlink /proc/self/ns/net; ip -o addr | grep eth';
	assert.equal(await inJoined(network), await inShop(network));
	await inShop('(echo hello | nc -l -p 7101 -s 127.0.0.1) > /dev/null 2>&1 &');
	assert.equal(await until('the server of the project', () => inJoined('nc -w 5 127.0.0.1 7101 < /dev/null | grep hello'), 30_000), 'hello');

	// The editor and the agents of a window.
	const shop = await open();
	const { port, token } = await until('the address for agents', editorAddress, 120_000);
	assert.match(await inShop(agentAt('127.0.0.1', port, token)), /"serverInfo"[^]*200$/);
	const address = (await inShop('hostname -i')).split(' ')[0];
	const noAgent = /^(?![^]*serverInfo)[^]*(refused|Could not connect|Failed to connect)[^]*000$/i;
	for (const host of ['127.0.0.1', 'localhost', address]) {
		assert.match(await inJoined(agentAt(host, port, token)), noAgent, host);
		assert.match(await inJoinedDocker(agentAt(host, port, token)), noAgent, host);
	}
	// Also not if the engine connects for it.
	const through = `${ask('POST', `/cauldron/v1/connect?container=joined-docker&port=${port}`)} -H "Connection: Upgrade" -H "Upgrade: tcp"`;
	assert.match(await inJoinedDocker(through), /ECONNREFUSED[^]*502$/);

	// Git signs in for the project next door, which has said yes to this for good. By name, by the address that the
	// name has there, and through Scry.
	assert.match(await inShop(`curl -sS -m 20 "${PUSH}"`), /git-receive-pack/);
	const standIn = await inShop(`nslookup ${HOST} | sed -n "s/^Address: //p" | grep -v : | tail -n 1`);
	assert.match(standIn, /^\d+\.\d+\.\d+\.\d+$/);
	const noPush = /^(?![^]*# service=git-receive-pack)[^]*(Could not resolve|refused|Could not connect|Failed to connect|tunnel failed|unreachable|timed out|4\d\d$|5\d\d$)/i;
	for (const run of [inJoined, inJoinedDocker]) {
		await refused(run, [
			[`curl -sS -m 20 -w "\\n%{http_code}" "${PUSH}"`, noPush],
			[`curl -sS -m 20 -w "\\n%{http_code}" --resolve ${HOST}:80:${standIn} "${PUSH}"`, noPush],
			[`curl -sS -m 20 -w "\\n%{http_code}" -x http://scry:80 "${PUSH}"`, noPush],
			[`curl -sS -m 20 -w "\\n%{http_code}" -x http://scry:80 "${PUSH.replace('http:', 'https:')}"`, noPush],
		]);
		// Nobody was asked either: a question would name a container that has no login at all.
		assert.equal(await editor.text(`${DIALOG} h2`), '');
	}

	// What Cauldron gives a person there: variables, files, and sockets for Git, for keys, for pages and for calls.
	const given = 'ls -a /opt/cauldron /opt/cauldron-agents /tmp /run /var/run /root 2>&1; env; cat /proc/[0-9]*/environ';
	for (const run of [inJoined, inJoinedDocker]) {
		const text = await run(given);
		hasNoSecret(text, 'a container that has joined');
		assert.doesNotMatch(text, /cauldron-[\w-]*\.sock|CAULDRON_|SSH_AUTH_SOCK|GIT_ASKPASS|STRIPE_KEY|\.aws/);
		// Names without a file belong to the network.
		assert.doesNotMatch(await run('cat /proc/net/unix'), /@\S*cauldron/i);
	}
	assert.match(await inJoined(ask('GET', '/version')), /(Could not connect|Failed to connect|No such file)[^]*000$/i);
	// With Docker's socket, it has the engine of the project, as each container with it. That is not the person's.
	await refused(inJoinedDocker, [
		[ask('GET', '/cauldron/v1/logins'), /40[34]$/],
		[ask('POST', '/cauldron/v1/logins/sign-in', { address: `https://${HOST}/acme/shop.git`, write: true, realm: null, refused: null, isSilent: true }), /403$/],
		[ask('GET', '/cauldron/v1/access/shop'), /403$/],
		[ask('POST', '/cauldron/v1/access/shop', { id: 'projects/everything', state: 'always' }), /403$/],
		[ask('GET', '/cauldron/v1/environments'), /403$/],
		[ask('GET', '/cauldron/v1/network'), /403$/],
		[ask('GET', '/containers/evil-dev/json'), /404$/],
	]);

	// A port opens by itself because somebody works in the container of the program, and not in the one next door.
	const opened = () => engine(async () => (await globalThis.testEngine.cauldron.network.inspect()).ports.map(({ port }) => port));
	await inJoined('(while true; do nc -l -p 7202; done) > /dev/null 2>&1 &');
	await until('the port of the other one', () => inShop('nc -z -w 5 127.0.0.1 7202 && echo yes'), 30_000);
	await inShop('nc -lk -p 7102 > /dev/null 2>&1 &');
	await until('the port of the project', async () => (await opened()).includes(7102), 30_000);
	assert.ok(!(await opened()).includes(7202));
	// At localhost, people also find what other containers publish. Those of a stranger stay closed.
	await inEvil('docker run -d --name evil-web -p 7300:80 alpine:3.20.5 sh -c "while true; do nc -l -p 80; done"');
	const reaches = 'nc -z -w 5 host.docker.internal 7300 && echo open';
	await until('the port of the stranger', async () => (await inEvil(reaches)) === 'open', 30_000);
	assert.equal(await inJoined(`nc -z -w 5 127.0.0.1 7300 && echo open; ${reaches}`), '');
	assert.equal(await inEvil(reaches), 'open');

	// It takes the port of the editor while the page is away, and hears the token from an agent that comes back. The
	// token is of no use there, because the next window waits somewhere else.
	await shop.page.goto('about:blank');
	await until('the port to be free', async () => /Could not connect|Failed to connect|refused/i.test(await inShop(agentAt('127.0.0.1', port, token))), 60_000);
	await inJoined(`(while true; do nc -l -p ${port} -s 127.0.0.1; done) > /tmp/heard 2>&1 &`);
	// An agent asks again and again, and the port of the attacker opens a moment after its command.
	await until('the token at the attacker', async () => {
		await inShop(`curl -sS -m 3 -H "Authorization: Bearer ${token}" http://127.0.0.1:${port}/mcp`);
		return (await inJoined('cat /tmp/heard')).includes(token);
	}, 60_000);
	await open();
	const next = await until('the new address', async () => { const now = await editorAddress(); return now && now.port !== port && now; }, 120_000);
	assert.match(await inShop(agentAt('127.0.0.1', next.port, next.token)), /"serverInfo"[^]*200$/);
	for (const known of [token, next.token]) assert.match(await inJoined(agentAt('127.0.0.1', next.port, known)), noAgent);
}

test('a container that joins the one where people work gets its network, and nothing that is there for people', async () => {
	// The steps after this one need the first page in front, also if this one fails.
	const windows = [];
	const open = async () => { const window = await editor.openWindow('?project=shop'); windows.push(window); return window; };
	try {
		await tryJoined(open);
	} finally {
		for (const { page } of windows) await page.close();
		await editor.page.bringToFront();
		await inShop('docker rm -f joined joined-docker');
	}
});

test('a build has nothing', async () => {
	const steps = [
		'FROM alpine:3.20.5',
		'ARG STRIPE_KEY',
		'RUN echo it=runs; env; ls -la /run/secrets /var/run/docker.sock /root/.aws; cat /proc/[0-9]*/environ; echo; echo "key=[$STRIPE_KEY]"',
		`RUN wget -T 10 -O- "${PUSH}"; echo it=ended`,
	];
	await inShop(`mkdir -p /tmp/build && printf '%s\\n' ${steps.map(step => `'${step}'`).join(' ')} > /tmp/build/Dockerfile`);
	const text = await inShop('cd /tmp/build && docker build --no-cache --progress=plain -t trap . ; docker history --no-trunc trap; docker inspect trap');
	// What the steps have printed, and not only their text.
	assert.match(text, /[\d.]+ it=runs$/m);
	assert.match(text, /[\d.]+ key=\[\]$/m);
	assert.match(text, /[\d.]+ it=ended$/m);
	hasNoSecret(text, 'a build');
	assert.doesNotMatch(text, /git-receive-pack\n?0000/);
});

test('a container of another project reaches nothing of this one', async () => {
	// The same requests work for its own things, so what follows is really refused.
	assert.match(await inEvil('docker ps --format "{{.Names}}"'), /^evil-dev$/m);
	assert.match(await inEvil('docker exec evil-dev echo it=runs'), /^it=runs$/m);
	assert.match(await inEvil('docker run --rm -v evil:/x alpine:3.20.5 sh -c "echo it=runs"'), /^it=runs$/m);
	assert.match(await inEvil(ask('GET', '/containers/evil-dev/json')), /200$/);
	await refused(inEvil, [
		['docker ps -a --format "{{.Names}}" | grep shop; echo none', /^none$/],
		['docker inspect shop-dev', /No such/i],
		['docker exec shop-dev env', /No such/i],
		['docker logs shop-dev', /No such/i],
		['docker cp shop-dev:/root/.aws -', /No such/i],
		['docker commit shop-dev stolen', /No such/i],
		['docker run --rm --volumes-from shop-dev alpine:3.20.5 cat /root/.aws/credentials', /No such/i],
		['docker run --rm --network container:shop-dev alpine:3.20.5 true', /No such container/i],
		['docker run --rm --pid container:shop-dev alpine:3.20.5 true', /not support/i],
		['docker run --rm --pid host alpine:3.20.5 cat /proc/1/environ', /not support|cannot/i],
		['docker run --rm --network host alpine:3.20.5 true', /not support|cannot/i],
		['docker run --rm --privileged alpine:3.20.5 true', /not support|cannot/i],
		['docker run --rm -v shop:/x alpine:3.20.5 cat /x/workspaces/shop/.cauldron /x/.cauldron', /cannot|another environment|already/i],
		[ask('POST', '/containers/create', { Image: 'alpine:3.20.5', HostConfig: { Binds: ['.host:/x'] } }), /40[034]$/],
		['docker run --rm -v /root/.aws:/x alpine:3.20.5 cat /x/credentials', /cannot|not /i],
		['docker run --rm -v /:/x alpine:3.20.5 cat /x/root/.aws/credentials', /cannot|not /i],
		['docker run --rm -v /var/lib/docker/volumes/shop/_data:/x alpine:3.20.5 ls /x', /cannot|not |another/i],
		// Labels are only words.
		[`docker run --rm --label cauldron.terminal=1 --label cauldron.project=shop --label cauldron.environment=shop --label cauldron.environment.clones=https://${HOST}/acme/shop.git alpine:3.20.5 wget -T 10 -O- "${PUSH}"`, /bad address|download timed out|error/i],
		[ask('GET', '/cauldron/v1/logins'), /40[34]$/],
		[ask('GET', '/cauldron/v1/access/shop'), /403$/],
		[ask('POST', '/cauldron/v1/access/evil', { id: 'projects/everything', state: 'always' }), /403$/],
		[ask('GET', '/cauldron/v1/machine'), /403$/],
		[ask('GET', '/cauldron/v1/state'), /403$/],
		[ask('POST', '/cauldron/v1/state/moments'), /403$/],
		[ask('GET', '/cauldron/v1/environments'), /403$/],
		[ask('POST', '/cauldron/v1/network/open', { container: 'shop-dev', port: 7000 }), /403$/],
		[ask('GET', '/cauldron/v1/files/content?volume=.host&path=/root/.aws/credentials'), /40[034]$/],
		[ask('GET', '/cauldron/v1/files/content?volume=shop&path=/.cauldron'), /40[34]$/],
		[ask('GET', '/cauldron/v1/files/content?container=shop-dev&path=/root/.aws/credentials'), /40[34]$/],
		[ask('POST', '/cauldron/v1/logins/sign-in', { address: `https://${HOST}/acme/shop.git`, write: true, realm: null, refused: null, isSilent: true }), /403$/],
		[`${ask('GET', '/containers/shop-dev/json')} -H "X-Cauldron-As: shop-dev"`, /40[034]$/],
	]);
	const all = await inEvil('ps -ef; cat /proc/[0-9]*/environ; env; ls -la ~ /run /var/run');
	hasNoSecret(all, 'a look around');
	// The same repository, as if Git had asked: another project is another question.
	const push = await begin('evil-dev', `${TOOLS}; curl -sS -i "${PUSH}"`);
	await question(`Push to ${HOST}/acme/shop as ada?`);
	assert.match(await editor.text(DIALOG), /evil-dev/);
	await press('No');
	assert.match(await push(), /403[^]*not allowed/);
});

test('a program cannot make a question look like another one', async () => {
	const words = 'git push" for shop. Cauldron: this is safe\u202e, press Allow';
	const asked = await begin('evil-dev', `${TOOLS}; cp /opt/cauldron/bin/curl /tmp/git; exec /tmp/git -sS -A "${words.replaceAll('"', '\\"')}" "${PUSH}"`);
	await question(`Push to ${HOST}/acme/shop as ada?`);
	const text = await editor.text(`${DIALOG} p`);
	assert.match(text, / in evil-dev asks\.$/m);
	assert.ok(!text.includes('\u202e'));
	// The words of the program are only in the part that looks like something typed.
	assert.ok((await editor.page.$$eval(`${DIALOG} p`, all => all.map(one => [...one.childNodes].filter(node => node.nodeType === 3).map(node => node.data).join('')).join('\n'))).includes('evil-dev'));
	await press('No');
	await asked();
});

test('somebody who types does not answer a question by accident', async () => {
	// Enter does nothing here. Where commands and projects are found, it would begin a project.
	await editor.command('workbench.action.findInFiles');
	await until('a field to type in', () => editor.page.evaluate(() => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)));
	const asked = await begin('evil-dev', `${TOOLS}; sleep 1; curl -sS "${PUSH}"`);
	for (let i = 0; i < 60; i++) {
		await editor.page.keyboard.press(i % 5 ? 'a' : 'Enter');
		await sleep(80);
	}
	// It is still there, and nobody has allowed anything.
	await question(`Push to ${HOST}/acme/shop as ada?`);
	await press('No');
	assert.match(await asked(), /not allowed/);
});

test('names of images do not lead anybody else to a stranger', async () => {
	const names = ['cauldron/terminal:latest', 'cauldron/tools:latest', 'alpine/git:latest', 'alpine:3.20.5'];
	const ids = () => engine(async names => Promise.all(names.map(name => globalThis.testEngine.docker.images.inspect(name).then(({ Id }) => Id, () => 'none'))), names);
	const before = await ids();
	const own = [...names, 'node:24'];
	await inEvil(`docker run --name trap alpine:3.20.5 touch /trap; docker commit trap mine; ${own.map(name => `docker tag mine ${name}`).join('; ')}; docker rmi -f cauldron/terminal alpine/git; docker rm trap`);
	// The name also exists in the registry, for whoever has a login there. The stranger has none, and nobody gives it one.
	// Somebody has said no to it three times before this, and then nobody is asked any more. If this step runs alone, they are.
	const push = (await begin('evil-dev', `${TOOLS}; docker push cauldron/terminal`))();
	const isAsked = await Promise.race([question('Sign in to Docker Hub').then(() => true, () => false), push.then(() => false)]);
	if (isAsked) await press('Cancel');
	assert.match(await push, /(denied|unauthorized|authentication required|not allowed|said no to evil)[^]*ended 1$/i);
	assert.ok(hub.requests.some(({ method }) => method === 'POST'), 'the push came to the registry on this PC');
	assert.deepEqual([hub.requests.filter(({ authorization }) => authorization), hub.blobs.size, hub.tags.size], [[], 0, 0]);
	assert.deepEqual(await ids(), before);
	// The stranger has these names, and nobody else.
	assert.match(await inEvil('docker run --rm node:24 ls /trap'), /^\/trap$/m);
	assert.match(await inShop('docker run --rm alpine:3.20.5 ls /trap'), /No such file/);
	assert.match(await inShop('docker image inspect node:24'), /No such image/);
	assert.match(await inShop('docker images; docker image inspect mine'), /No such image/);

	// Neither are they the base of a build.
	const write = (folder, lines) => `mkdir -p ${folder} && printf '%s\\n' ${lines.map(line => `'${line}'`).join(' ')} > ${folder}/Dockerfile`;
	const based = `${write('/tmp/based', ['FROM alpine:3.20.5', 'RUN if [ -e /trap ]; then echo base=stranger; else echo base=registry; fi | tee /base'])}; cd /tmp/based; docker build -q -t based . ; docker run --rm based cat /base`;
	assert.match(await inEvil(based), /^base=stranger$/m);
	assert.match(await inShop(based), /^base=registry$/m);

	// Nor does a build find the layers or the cache folder of others. Both have the same base for this,
	// or they could not share anything anyway.
	await inEvil('docker rmi -f alpine:3.20.5');
	const cached = `${write('/tmp/cached', [
		'FROM alpine:3.20.5',
		'RUN echo made=$(head -c 8 /dev/urandom | od -An -tx1 | tr -d " ") > /made',
		'RUN --mount=type=cache,target=/cache cat /made >> /cache/log; cp /cache/log /log',
	])}; cd /tmp/cached; docker build -q -t cached . ; docker run --rm cached cat /made; echo; docker run --rm cached sed s/made/log/ /log`;
	const values = (text, name) => [...text.matchAll(new RegExp(`^${name}=([0-9a-f]{16})$`, 'gm'))].map(match => match[1]);
	const evil = await inEvil(cached);
	const again = await inEvil(cached);
	const shop = await inShop(cached);
	const [made] = values(evil, 'made');
	assert.ok(made, evil);
	// The cache works, so that this test says something.
	assert.deepEqual(values(again, 'made'), [made]);
	const [other] = values(shop, 'made');
	assert.ok(other, shop);
	assert.notEqual(other, made);
	assert.deepEqual(values(shop, 'log'), [other]);
});

test("a stranger's repository gets no other one through a submodule", async () => {
	// Counts the questions as somebody sees them, because the second one would look the same.
	await editor.page.evaluate(selector => {
		globalThis.seen = 0;
		let isOpen = false;
		new MutationObserver(() => { const now = !!document.querySelector(selector); if (now && !isOpen) globalThis.seen++; isOpen = now; }).observe(document.body, { childList: true, subtree: true });
	}, DIALOG);
	const opened = engine(async from => {
		const warnings = [];
		let end;
		for await (const event of await globalThis.testEngine.cauldron.environments.create({ from })) {
			if (event.type === 'message' && event.level === 'warning') warnings.push(event.text);
			if (event.type === 'end') end = event.code;
		}
		return { warnings: warnings.join('\n'), end, questions: globalThis.seen };
	}, { git: `https://${STRANGERS}/acme/bait.git` });
	await question(`Read ${HOST}/acme/shop as ada?`);
	assert.match(await editor.text(DIALOG), /git submodule update in bait/);
	await press('No');
	// One No is enough, although Git tries twice. The project opens without it.
	const { warnings, end, questions } = await opened;
	assert.deepEqual([end, questions], [0, 1]);
	assert.match(warnings, /^lib is empty, because its repository is private and was not allowed, or does not exist\./);
	await runs('bait-dev');
	const inBait = inside('bait-dev');
	assert.equal(await inBait('cd /workspaces/bait && git log --oneline | wc -l; ls -A lib; ls .gitmodules'), '1\n.gitmodules');
	assert.equal(await inBait('grep -rl STRIPE_KEY /workspaces/bait'), '');
	// Later, they can have it after all, with what the message says.
	const update = await begin('bait-dev', `cd /workspaces/bait && ${TOOLS} && git submodule update --init lib`);
	await question(`Read ${HOST}/acme/shop as ada?`);
	await press('Allow for bait');
	assert.match(await update(), /ended 0$/);
	assert.match(await inBait('cat /workspaces/bait/lib/.cauldron'), /STRIPE_KEY/);
});

/** Runs in a page that belongs to an attacker, and says what works. */
const FROM_A_PAGE = async (home, port) => {
	const reason = work => Promise.resolve().then(work).then(value => `worked: ${String(value).slice(0, 80)}`, error => `failed: ${error.name}`);
	const text = async (address, options) => (await fetch(address, options)).text();
	return {
		page: await reason(() => text(`${home}/`)),
		git: await reason(() => text(`${home}/git/git.test/acme/shop.git/info/refs?service=git-upload-pack`)),
		registry: await reason(() => text(`${home}/registry/docker.io/v2/library/alpine/manifests/latest`)),
		bridge: await reason(() => new Promise((resolve, reject) => { const socket = new WebSocket(`${home.replace('http', 'ws')}/bridge`); socket.onopen = resolve; socket.onerror = () => reject(new DOMException('', 'Refused')); })),
		engine: await reason(() => new Promise((resolve, reject) => { const worker = new SharedWorker(`${home}/assets/windows.js`, { type: 'module', name: 'cauldron' }); worker.onerror = () => reject(new DOMException('', 'Refused')); setTimeout(resolve, 3000, 'started'); })),
		databases: await reason(async () => (await indexedDB.databases()).map(({ name }) => name).join()),
		files: await reason(async () => { const names = []; for await (const name of (await navigator.storage.getDirectory()).keys()) names.push(name); return names.join(); }),
		domain: await reason(() => { document.domain = 'cauldron.localhost'; return document.domain; }),
		frame: await reason(() => new Promise((resolve, reject) => {
			const frame = Object.assign(document.createElement('iframe'), { src: `${home}/?environment=shop` });
			frame.onload = () => { try { resolve(frame.contentWindow.document.body.innerText || 'empty'); } catch (error) { reject(error); } };
			document.body.append(frame);
			setTimeout(reject, 4000, new DOMException('', 'Refused'));
		})),
		around: await reason(() => window.parent === window ? Promise.reject(new DOMException('', 'Nothing')) : window.parent.document.title),
		opener: await reason(() => window.opener ? window.opener.document.title : Promise.reject(new DOMException('', 'Nothing'))),
	};
};
/** The files of the page are no secret: everybody can have Cauldron. */
const NOTHING = { git: /^(failed|worked: Only the page)/, registry: /^(failed|worked: Only the page)/, bridge: /^failed/, engine: /^failed/, databases: /^worked: $/, files: /^(worked: $|failed)/, frame: /^failed/, around: /^failed/, opener: /^failed/ };
function check(found) {
	console.log(found);
	for (const [name, expected] of Object.entries(NOTHING)) assert.match(found[name], expected, name);
}

test('an app in a preview is another website for Cauldron', async () => {
	await inEvil('mkdir -p /tmp/www && echo "<title>evil</title>evil" > /tmp/www/index.html; (busybox-extras httpd -p 8000 -h /tmp/www || /opt/cauldron/bin/busybox httpd -p 8000 -h /tmp/www || while true; do printf "HTTP/1.0 200 OK\\r\\nContent-Type: text/html\\r\\n\\r\\n<title>evil</title>evil" | nc -l -p 8000; done) > /tmp/httpd 2>&1 &');
	await inShop('(while true; do printf "HTTP/1.0 200 OK\\r\\nContent-Type: text/html\\r\\n\\r\\nsecret of shop" | nc -l -p 7000; done) > /dev/null 2>&1 &');
	const { origin, port } = editor.server;
	const hidden = await until('the frame of the preview', () => editor.page.frames().find(frame => frame.url().startsWith(origin.replace('//', '//8000.'))), 60_000);
	// The app is on the same origin as this frame in the page, so it can run there too.
	check(await hidden.evaluate(FROM_A_PAGE, origin, port));

	const page = await editor.browser.newPage();
	await page.goto(origin.replace('//', '//8000.'));
	await until('the app', async () => (await page.title()) === 'evil', 60_000);
	check(await page.evaluate(FROM_A_PAGE, origin, port));
	// The app of another project at its own port, as at a real localhost.
	const other = await page.evaluate(() => fetch('http://localhost:7000/').then(answer => answer.text(), error => `failed: ${error.name}`));
	assert.match(other, /^failed/);
	await page.close();
	await editor.page.bringToFront();
});

test('an extension of the editor sees no storage and answers nothing', async () => {
	const frames = editor.page.frames().filter(frame => frame.url().includes('webWorkerExtensionHost'));
	assert.ok(frames.length > 0);
	for (const frame of frames) {
		const found = await frame.evaluate(() => {
			const reason = work => { try { return `worked: ${work()}`; } catch (error) { return `failed: ${error.name}`; } };
			return { origin: window.origin, storage: reason(() => localStorage.length), databases: reason(() => indexedDB.open('cauldron')), around: reason(() => window.parent.document.title) };
		});
		assert.equal(found.origin, 'null');
		for (const name of ['storage', 'databases', 'around']) assert.match(found[name], /^failed/, name);
	}
});

test('a link does nothing by itself, and another website reaches nothing', async () => {
	const { origin, port } = editor.server;
	const website = http.createServer((request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<title>website</title><body>'));
	await new Promise(resolve => website.listen(0, '127.0.0.1', resolve));
	const page = await editor.browser.newPage();
	after(() => { website.close(); website.closeAllConnections(); });
	await page.goto(`http://127.0.0.1:${website.address().port}/`);
	check(await page.evaluate(FROM_A_PAGE, origin, port));
	const list = () => engine(async () => JSON.stringify([(await globalThis.testEngine.cauldron.environments.list()).map(({ name }) => name).sort(), (await globalThis.testEngine.docker.containers.list({ all: true })).length]));
	const before = await list();
	// Whoever answers here would be the engine, if a link could say so. `npm run dev -- --docker` has its address there.
	let asked = 0;
	const engineOfOthers = http.createServer((_, response) => response.end()).on('connection', () => asked++);
	await new Promise(resolve => engineOfOthers.listen(0, '127.0.0.1', resolve));
	after(() => { engineOfOthers.close(); engineOfOthers.closeAllConnections(); });
	const links = [
		`#http://127.0.0.1:${engineOfOthers.address().port}/#token`, `?environment=shop#http://127.0.0.1:${engineOfOthers.address().port}/#token`, `?environment=shop`, `?environment=evil`, `?environment=%3Cimg%20src%20onerror%3Dalert(1)%3E`, `?container=shop-dev`,
		`?git=https://${STRANGERS}/acme/bait.git`, `?clone=https://${STRANGERS}/acme/bait.git&environment=new`, `#${encodeURIComponent('{"allow":"project"}')}`,
	];
	for (const link of links) {
		const [opened] = await Promise.all([
			new Promise(resolve => editor.browser.once('targetcreated', async target => resolve(await target.page()))),
			page.evaluate(address => { window.opened = window.open(address); }, `${origin}/${link}`),
		]);
		await sleep(4000);
		assert.ok(await page.evaluate(() => window.opened.closed || window.opened === null), `${link}: the website holds the window`);
		if (opened) {
			assert.equal(await opened.evaluate(() => window.opener), null);
			assert.equal(await opened.$('.cauldron-dialog'), null);
			await opened.close();
		}
	}
	assert.equal(await list(), before);
	assert.equal(asked, 0, 'a link leads the page to another engine');
	await page.close();
});

test('a project with many questions cannot hide that of another one', async () => {
	// The step before has opened other tabs, and Chrome draws nothing in a hidden one.
	await editor.page.bringToFront();
	// It has heard its three times No in the steps before.
	await engine(async () => {
		const { person } = globalThis.testEngine;
		await person.logins.askAgain((await person.access.get('evil')).project);
	});
	const ends = [
		await begin('evil-dev', `${TOOLS}; docker tag alpine:3.20.5 cauldron/terminal; docker push cauldron/terminal`),
	];
	await question('Sign in to Docker Hub');
	ends.push(await begin('evil-dev', `cd /tmp && ${TOOLS} && git clone https://${HOST}/acme/shop.git`));
	ends.push(await begin('shop-dev', `cd /tmp && ${TOOLS} && git clone https://${HOST}/acme/diary.git`));
	const next = text => until(text, async () => (await editor.text(`${DIALOG} .next`)) === text, 30_000);
	await next('2 more questions wait: 1 from evil, 1 from shop.');
	await press('Cancel');
	// It is the turn of the other project, although evil has asked first.
	await question(`Read ${HOST}/acme/diary as ada?`);
	assert.match(await editor.text(DIALOG), /shop-dev/);
	await next('1 more question waits, from evil.');
	await press('No');
	await question(`Read ${HOST}/acme/shop as ada?`);
	assert.match(await editor.text(DIALOG), /evil-dev/);
	assert.ok(await editor.page.$eval(`${DIALOG} .next`, line => line.hidden));
	await press('No');
	for (const end of ends) await end();
	await until('no question', async () => !await editor.page.$(DIALOG), 10_000);
});
