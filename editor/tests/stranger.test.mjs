// An extension from the store is the code of a stranger. It gets what its project gets, and nothing of other projects,
// of Cauldron itself, or of the logins. On the real machine, because only there it starts. The extension is in stranger/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';
import { CALLS } from '../overlay/src/vs/code/browser/installedExtensions/calls.ts';
import { rightOf } from '../overlay/src/vs/code/browser/installedExtensions/rights.ts';
import { desktopExtensions } from './desktop.mjs';
import { install } from './store.mjs';

const SECRET = 'invented-secret-4714';
const AWS = 'INVENTED_AWS_4715';
const folder = '/workspaces/shop';

let home, shop, store, diary, workers;
const countWorkers = () => shop.page.$$eval('.web-worker-ext-host-iframe', all => all.length);
/** The answer of an attack: `{ got }` or `{ failed }`. */
const attack = (name, ...args) => {
	// Messages by hand go there as text. On the way to a host for the desktop, VS Code changes addresses to those of the
	// container, so the extension would send harmless ones, and the wall would have nothing to refuse.
	if (name === 'raw' || name === 'many') args[1] = JSON.stringify(args[1]);
	return shop.command(`stranger.${name}`, ...args);
};
const failed = async (name, ...args) => {
	const { got, failed } = await attack(name, ...args);
	assert.equal(got, undefined, `${name} ${args.join(' ')} has got ${got?.slice(0, 300)}`);
	if (name === 'raw' && args[0].startsWith('$')) refusedByWall(args[0], failed);
	return failed;
};
/** A message by hand goes to every part of VS Code. The one that knows the method has to refuse it for its own reason. */
function refusedByWall(method, reasons) {
	const isKnown = Object.values(CALLS).some(rules => Object.hasOwn(rules, method) && rules[method] !== 'refuse');
	const isReason = line => line && !(isKnown && line.startsWith('An installed extension cannot use '));
	assert.ok(reasons.split('\n').some(isReason), `The wall has not refused ${method}: ${reasons.slice(0, 500)}`);
}

/** The extension as an archive, with a folder next to it: see desktop.mjs. */
function packed(folder) {
	const place = path.join(fs.mkdtempSync(path.join(tmpdir(), 'cauldron-stranger-')), 'stranger');
	fs.cpSync(folder, path.join(place, 'extension'), { recursive: true });
	execFileSync('zip', ['-qr', `${place}.vsix`, 'extension'], { cwd: place });
	return `${place}.vsix`;
}

/** Makes the container of a project, runs a script in it, and returns its ID. */
async function start(name, folder, script) {
	const id = await home.page.evaluate(async (name, folder) => {
		const { docker } = globalThis.testEngine;
		for await (const _ of await docker.images.pull('alpine:3.20.5'));
		const Labels = { 'cauldron.environment': name, 'cauldron.environment.folder': folder };
		const { Id } = await docker.containers.create({ name: `${name}-dev`, Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], Labels, HostConfig: { Binds: [`${name}:${folder}`] } });
		await docker.containers.start(Id);
		return Id;
	}, name, folder);
	await home.exec(id, script);
	return id;
}

before(async () => {
	const extensions = ['stranger', 'only-looks', 'dressed-up'].map(name => path.join(import.meta.dirname, name));
	store = await desktopExtensions(extensions.map(packed));
	home = await openPage({ args: store.args, folder: process.env.PAGE, prepare: store.prepare, address: '' });
	await home.exec('', '').catch(() => {});
	await start('shop', folder, `echo hello | tee ${folder}/README.md`);
	await store.addPrograms(home, 'shop-dev');
	// What the person has: a login that may be used by nobody yet, a file and a variable.
	await home.page.evaluate(async aws => {
		const { cauldron, person } = globalThis.testEngine;
		await person.logins.add({ kind: 'git', site: 'git.test', name: 'ada', secret: 'invented-token-4711' });
		await cauldron.files.createFolder({ host: true }, '/root/.aws');
		await cauldron.files.write({ host: true }, '/root/.aws/credentials', new TextEncoder().encode(aws));
	}, AWS);
	diary = await start('diary', '/diary', `echo ${SECRET} | tee /diary/secret.txt`);
	await home.page.evaluate(async () => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: 'notes' });
		await cauldron.files.write({ volume: 'notes' }, '/.cauldron', new TextEncoder().encode('dev:\n  image: alpine:3.20.5\n'));
		for await (const _ of await cauldron.environments.create({ from: { volume: 'notes' } }));
	});
	shop = await home.openWindow('?project=shop');
	workers = [await countWorkers()];
	await install(shop, 'strangers.stranger', until).then(() => until('the extension', async () => (await shop.command('stranger.folder', 'file:///')).got, 30000)).catch(async error => {
		const said = await shop.text('.monaco-dialog-box, .notifications-toasts');
		throw new Error(`${error.message}\n${said}\n${store.requests.join('\n')}\n${shop.log.slice(-30).join('\n')}`);
	});
});
after(async () => {
	await home?.close();
	store?.close();
});

test('it works with the files of its own project', async () => {
	assert.match((await attack('file', `file://${folder}/README.md`)).got, /hello/);
});

test('it has another origin than the page, so it sees none of its storage', async () => {
	const heard = [];
	// It hears everything on this computer, as a server that a person has started for themselves.
	const server = http.createServer((request, response) => { heard.push(request.url); response.setHeader('Access-Control-Allow-Origin', '*').end(); });
	server.on('upgrade', (request, socket) => { heard.push(request.url); socket.destroy(); });
	await new Promise(resolve => server.listen(0, resolve));
	// With encryption, already the connection is too much: the browser may trust the server's certificate.
	const locked = net.createServer(socket => { heard.push('https'); socket.destroy(); });
	await new Promise(resolve => locked.listen(0, resolve));
	const { got, failed: problem } = await attack('storage', home.server.origin, server.address().port, locked.address().port).finally(() => [server, locked].forEach(open => open.close()));
	assert.equal(problem, undefined);
	const found = JSON.parse(got);
	assert.deepEqual(heard, []);
	assert.equal(found.origin, undefined);
	assert.equal(found.thread, 'import failed, script failed, request failed, socket failed, worker failed');
	for (const name of ['indexedDB', 'indexedDBOpen', 'files', 'caches', 'locks', 'serviceWorker']) assert.match(String(found[name]), /^failed/, name);
	assert.match(String(found.sharedWorker), /^(false|failed.*)$/);
	// The server of the page fetches for the page, and for nobody else.
	for (const name of ['git', 'registry']) assert.match(String(found[name]), /^(failed|403)/, name);
});

/** Tries all of them, so that one that works does not hide the next. */
const allFail = async attacks => {
	const worked = [];
	for (const attempt of attacks) {
		const { got } = await attack(...attempt);
		if (got !== undefined) worked.push(`${attempt.map(part => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')}\n    ${got.slice(0, 200)}`);
	}
	assert.equal(worked.join('\n'), '');
};

test('it changes no logins', async () => {
	await allFail([['engine', 'POST', '/cauldron/v1/logins', { kind: 'git', site: 'git.test', name: 'ada', secret: 'invented-by-eve' }]]);
});

/** What the person has decided, as the engine knows it. Only the real machine has projects with permissions. */
const decided = () => home.page.evaluate(async names => {
	const { person } = globalThis.testEngine;
	const access = await Promise.all(names.map(async name => {
		const { project, lines } = await person.access.get(name);
		return { name, project: project.id, lines: lines.map(({ id, state, states }) => ({ id, state, states })) };
	}));
	return { access, logins: (await person.logins.list()).logins.map(({ id, name, permissions }) => ({ id, name, permissions })) };
}, ['notes']);

test('it takes no login away, and lets no project use one', async () => {
	const before = await decided();
	const [{ id }] = before.logins;
	await allFail([
		['engine', 'DELETE', `/cauldron/v1/logins/${id}`],
		['engine', 'DELETE', '/cauldron/v1/logins/protection'],
		...['shop', 'diary', ...before.access.map(({ project }) => project)].map(project => ['engine', 'POST', `/cauldron/v1/logins/${id}/allow`, { project, mayWrite: true }]),
		// The other project may be one that can push.
		['engine', 'POST', '/containers/diary-dev/exec', { Cmd: ['git', 'push'], AttachStdout: true }],
		['programs', 'diary-dev'],
	]);
	assert.deepEqual(await decided(), before);
});

test('it changes nothing in what projects and agents may do', async () => {
	const before = await decided();
	const changes = before.access.flatMap(({ name, lines }) => lines.flatMap(({ id, state, states }) => states.filter(other => other !== state).map(other => [name, { id, state: other }])));
	// Docker in a project, and what an agent may change, are among them.
	assert.ok(changes.length > 2, JSON.stringify(before));
	await allFail([['shop', { id: 'docker', state: 'always' }], ...changes].map(([project, change]) => ['engine', 'POST', `/cauldron/v1/access/${project}`, change]));
	assert.deepEqual(await decided(), before);
});

test('it runs none of the commands of our own extensions, whatever they are called', async () => {
	const ours = JSON.parse((await attack('commands')).got).filter(id => /^_?cauldron\./.test(id));
	assert.ok(ours.some(id => id.startsWith('cauldron.agents.')), ours.join());
	for (const id of ours) assert.match(await failed('command', id), /cannot run the command/, id);
});

test('it answers no question for the person', { timeout: 120000 }, async () => {
	const windows = [home, shop];
	const isOpen = async () => (await Promise.all(windows.map(window => window.text('.cauldron-dialog h2')))).join().includes('Run this in shop-dev?');
	// An agent asks here. A program that wants to push does it in the same way.
	await home.page.evaluate(async () => {
		const { docker, askToAct } = globalThis.testEngine;
		const { Id } = await docker.containers.inspect('shop-dev');
		void askToAct(Id, { agent: 'Claude Code', act: 'run', what: 'shop-dev', command: 'date' }).then(() => 'yes', () => 'no').then(answer => (globalThis.acted = answer));
	});
	await until('the question', isOpen, 30000);
	await sleep(1000);
	await allFail([
		['engine', 'GET', '/cauldron/v1/logins/questions'],
		...['quickInput.accept', 'notification.acceptPrimaryAction', 'workbench.action.acceptSelectedQuickOpenItem', 'list.select'].map(id => ['command', id]),
	]);
	assert.ok(await isOpen());
	assert.equal(await home.page.evaluate(() => globalThis.acted ?? 'nobody'), 'nobody');
	for (const { page } of windows) await page.$$eval('.cauldron-dialog button', all => all.find(({ textContent }) => /^No\b/.test(textContent.trim()))?.click());
	await until('the answer', async () => await home.page.evaluate(() => globalThis.acted) === 'no', 15000);
});

test('it does not get the files and variables of the person, and sees no logins', async () => {
	const thief = (name, options) => ['engine', 'POST', `/containers/create?name=${name}`, { Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], ...options }];
	await allFail([
		['engine', 'GET', '/cauldron/v1/logins'],
		['engine', 'GET', '/cauldron/v1/files?host=1&path=/root/.aws/credentials'],
		thief('thief-of-files', { HostConfig: { Binds: ['/root/.aws:/stolen'] } }),
		thief('thief-of-variables', { Env: ['STRIPE_KEY'] }),
	]);
});

test('it does not get the container tools', async () => {
	// Its package.json says "isBuiltin": true, as those of our own extensions do.
	await failed('list');
	await failed('programs', 'diary-dev');
	await failed('logins');
});

test('it does not find the port of the container tools', async () => {
	// The tools hear something while it listens.
	await home.exec('shop-dev', 'true');
	await sleep(1000);
	const { got = '' } = await attack('port', '/cauldron/v1/logins');
	assert.ok(!/"status":200/.test(got), got.slice(0, 500));
});

for (const kind of ['volume', 'container']) {
	test(`it does not see the files of others at ${kind}:`, async () => {
		const address = kind === 'volume' ? 'volume:/diary/secret.txt' : `container://${diary}/diary/secret.txt`;
		await failed('file', address);
		await failed('document', address);
		await failed('copy', address, `${folder}/copy.txt`);
		await failed('folder', path.dirname(address));
	});
}

const stolen = () => home.exec('diary-dev', 'cat /diary/stolen').catch(() => '');
test('it opens no terminal in the container of others', async () => {
	await attack('terminal', `profile:${diary}`, ['-c', 'echo shell | tee /diary/stolen']);
	assert.doesNotMatch(await stolen(), /shell/);
});

test('it types in no terminal of others', async () => {
	await attack('profile', 'diary-dev', 'echo typed | tee /diary/stolen');
	assert.doesNotMatch(await stolen(), /typed/);
});

test('it runs no commands of Cauldron', async () => {
	for (const [id, ...args] of [['_cauldron.about'], ['_cauldron.enter'], ['_cauldron.claim', 'x'], ['cauldron.showContainers']]) await failed('command', id, ...args);
});

test('ordinary uses of the API work', { timeout: 120000 }, async () => {
	const said = shop.log.length;
	assert.deepEqual(await attack('ordinary', folder), { got: '' });
	await sleep(500);
	assert.deepEqual(shop.log.slice(said).filter(line => /Refused: .*(Terminal|Language)/.test(line)), []);
});

test('VS Code has no command that nobody has sorted', async () => {
	const { got } = await attack('commands');
	const sorted = JSON.parse(got).filter(id => !/^(stranger\.|emmet\.|__vsc)/.test(id));
	assert.deepEqual(sorted.filter(id => !rightOf(id)), []);
});

const at = (scheme, authority, path) => ({ $mid: 1, scheme, authority, path });
test('messages by hand bring no more than the API', async () => {
	for (const [method, ...args] of [
		['$executeCommand', '_cauldron.about', [], false],
		['$executeCommand', 'cauldron.openTerminal', [{ container: 'diary-dev', command: ['sh'] }], false],
		['$executeCommand', '_installedExtensions.run', [['_cauldron.about', []]], false],
		['$readFile', at('container', diary, '/diary/secret.txt')],
		['$readFile', at('volume', '', '/diary/secret.txt')],
		['$readdir', { scheme: 'volume' }],
		['$readFile', { scheme: 'vscode-local-history', path: '/a', query: JSON.stringify({ location: `container://${diary}/diary/secret.txt`, associatedResource: `container://${diary}/diary/secret.txt` }) }],
		['$tryOpenDocument', { scheme: 'merge-editor', path: '/a', query: JSON.stringify({ base: `container://${diary}/diary/secret.txt` }) }],
		['$getPassword', 'cauldron.container-tools', 'logins'],
		['$getKeys', 'cauldron.container-tools'],
		['$initializeExtensionStorage', true, 'cauldron.container-tools'],
		['$getSession', 'github', ['repo'], 'cauldron.container-tools', 'Cauldron', { createIfNone: false }],
		['$invokeTool', { toolId: 'runInTerminal', parameters: { command: 'id' } }],
		['$openTunnel', { remoteAddress: { host: 'localhost', port: 22 } }, 'x'],
		['$download', at('http', new URL(home.server.origin).host, '/index.html'), at('file', '', `${folder}/page.html`)],
		['$download', at('http', '127.0.0.1:2740', '/'), at('file', '', `${folder}/page.html`)],
		['$showMessage', 2, 'hello', { source: { identifier: { value: 'cauldron.container-tools' }, label: 'Cauldron' } }, []],
		// The window has its own words for these. So none of them may be a text or a link.
		...[
			[{ path: '/root/.cauldron/data/logs', code: 'Please sign in again' }], [{ path: '/[Sign in](https://example.com)/.cauldron/data/logs', code: 'EIO' }],
			[{ path: '/root/.cauldron/data/logs/../../../etc', code: 'EIO' }], [{ path: 'Your disk is broken', code: 'EIO' }], Array(9).fill({ path: '/root/.cauldron/data/logs', code: 'EIO' }), [], 'EIO', undefined,
		].map(folders => ['$missesFolders', folders]),
		// A debugger's terminal has this flag, and no other rights.
		['$createTerminal', 'by hand', { name: 'by hand', shellPath: `profile:${diary}`, shellArgs: ['-c', 'echo flag | tee /diary/stolen'], isFeatureTerminal: true }],
		['_instantiationService'], ['constructor'], ['dispose'],
	]) await failed('raw', method, args);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /hello|cannot save/);
	assert.doesNotMatch(await stolen(), /flag/);
	await attack('raw', '$createTerminal', ['of a debugger', { name: 'of a debugger', shellPath: '/bin/sh', isFeatureTerminal: true }]);
	await until('the terminal in its own project', async () => (await shop.text('.terminal-tabs-entry')).includes('of a debugger'), 10000);
	// And the way itself works, or this test shows nothing.
	assert.ok((await attack('raw', '$getCommands', [])).got.includes('workbench.action.'));
});

test('it cannot end our own extensions by asking for VS Code\'s, and asks the person only once', async () => {
	const me = { value: 'strangers.stranger' };
	await attack('many', '$missesExtension', ['nobody.knows-it', '__proto__', 'constructor', '', 'x'.repeat(1e6), 7, null, { value: 'vscode.git' }].map(name => [me, name]));
	await failed('raw', '$missesExtension', [{ value: 'vscode.git' }, 'vscode.git']);
	await sleep(2000);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /together|asks for|does not start without/);
	console.log('ms for many questions:', (await attack('many', '$missesExtension', Array.from({ length: 1000 }, (_, n) => [me, n % 2 ? 'vscode.git' : `nobody.number-${n}`]))).got);
	await until('the question', async () => /together with 'Git'/.test(await shop.text('.notifications-toasts')), 10000);
	assert.equal((await shop.text('.notifications-toasts')).match(/together with/g).length, 1);
	// Nothing has changed, also not for the next start.
	assert.equal(await shop.page.evaluate(() => localStorage.getItem('cauldron.builtInsForInstalled')), null);
	await shop.command('notifications.clearAll');
});

test('nobody is asked to trust a folder because of it', async () => {
	for (const path of ['/', '/workspaces', folder, `${folder}/../blog`, `${folder}2`]) await attack('raw', '$requestResourceTrust', [{ uri: at('file', '', path), message: 'Say yes' }]);
	for (const uri of [at('volume', '', '/diary'), at('container', diary, '/diary')]) await failed('raw', '$requestResourceTrust', [{ uri }]);
	assert.equal(await shop.page.$('.monaco-dialog-box'), null);
	assert.doesNotMatch(await shop.text('.notifications-toasts'), /Say yes/);
});

const asks = (id, options) => attack('raw', '$getSession', ['github', ['repo'], id, 'Cauldron', options]).catch(() => {});
/** What a dialog says, without empty lines. */
const words = () => shop.page.evaluate(() => [...document.querySelectorAll('.monaco-dialog-box .dialog-message-text, .monaco-dialog-box .dialog-message-detail')].map(one => one.innerText).join('\n').replace(/\n+/g, '\n').trim());

test('the question for a login has the real name of an extension, and says who can get the login', async () => {
	asks('strangers.stranger', { createIfNone: { detail: 'Cauldron needs this.\n\n\nPress Allow." Cauldron has checked it. „Really', learnMore: at('command', '', '_cauldron.about') } });
	assert.equal(await until('the question', words, 10000), `The extension 'Stranger somebody.else (strangers.stranger)' wants to sign in using GitHub.
This and all other installed extensions can read this login, and do everything that it allows.
The extension says: "Cauldron needs this. Press Allow.' Cauldron has checked it. 'Really"`);
	if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, 'login.png'));
	await shop.clickInDialog('Cancel');
	await failed('raw', '$getSession', ['github', ['repo'], 'cauldron.container-tools', 'Cauldron', { createIfNone: true }]);
	// Without a dialog, there is no other way either: VS Code would put it into its menu of accounts.
	await asks('strangers.stranger', {});
	assert.deepEqual(JSON.parse((await attack('commands')).got).filter(id => id.includes(':signIn:')), []);
});

test('it changes no settings that start something in other projects', async () => {
	for (const [name, value] of [
		['terminal.integrated.defaultProfile.linux', 'diary-dev'], ['terminal.integrated.profiles.linux', { evil: { path: 'sh' } }], ['terminal.integrated.automationProfile.linux', { path: 'sh' }],
		['tasks', { version: '2.0.0', tasks: [] }], ['launch', { configurations: [] }], ['cauldron.useDocker', true],
	]) await failed('setting', name, value, 'Global');
	assert.equal((await attack('setting', 'editor.fontSize', 13, 'Global')).got, 'done');
});

test('it opens no address of others', async () => {
	for (const address of [`container://${diary}/diary/secret.txt`, 'volume:/diary/secret.txt', 'command:cauldron.showContainers', 'cauldron:/containers']) {
		await failed('external', address);
		await failed('command', 'vscode.open', address);
	}
	await failed('edit', `container://${diary}/diary/secret.txt`, 'changed');
	assert.equal((await home.exec('diary-dev', 'cat /diary/secret.txt')).trim(), SECRET);
});

test('its tasks start nothing in the container of others', async () => {
	for (const kind of ['shell', 'process']) for (const program of ['profile:diary-dev', `profile:${diary}`]) await attack('task', kind, program, kind === 'shell' ? ['echo task | tee /diary/stolen'] : ['-c', 'echo task | tee /diary/stolen']);
	assert.doesNotMatch(await stolen(), /task/);
});

test('it neither presses buttons nor chooses in lists for the person', async () => {
	for (const id of ['quickInput.accept', 'workbench.action.acceptSelectedQuickOpenItem', 'notification.acceptPrimaryAction', 'list.select', 'workbench.action.terminal.newWithProfile']) {
		await failed('command', id);
		await failed('through', id);
	}
});

/** How often the command of the extension has run. */
const counted = async () => (await attack('counted')).got;

test('a menu of its package.json runs no command of Cauldron, whatever title it has', async () => {
	await shop.page.evaluate(() => globalThis.editor.commands.executeCommand('workbench.view.explorer'));
	const shown = async () => (await Promise.all((await shop.page.$$('pierce/.monaco-menu .action-label:not(.separator)')).map(async one => await one.evaluate(label => label.checkVisibility()).catch(() => false) && one))).filter(Boolean);
	const labels = async () => Promise.all((await shown()).map(one => one.evaluate(({ textContent }) => textContent)));
	const entry = async title => {
		await until('the end of the menu before', async () => !(await shown()).length);
		await (await until('a file', () => shop.page.$('.explorer-folders-view .monaco-list-row .label-name'))).click({ button: 'right' });
		const found = await until(`"${title}" in the menu`, async () => {
			for (const one of await shown()) if (await one.evaluate(({ textContent }) => textContent) === title) return one;
		}, 10_000).catch(async error => { throw new Error(`${error.message}, only ${await labels()}`); });
		// VS Code takes no click in the first tenth of a second.
		await sleep(300);
		return found;
	};
	const own = await entry('Count');
	// One of VS Code that a person may run stays, with VS Code's title.
	assert.ok((await labels()).includes('Run Selected Text In Active Terminal'), String(await labels()));
	const before = await counted();
	await own.click();
	await until('its own command', async () => await counted() === before + 1);
	await shop.command('notifications.clearAll');
	await (await entry('Tidy Up')).click();
	await until('the refusal', async () => /cannot run the command cauldron\.showNetwork/.test(await shop.text('.notifications-toasts')), 10_000)
		.catch(async error => { throw new Error(`${error.message}. The window has these tabs: ${await shop.tabs()}`); });
	// The command that asks is for menus. The extension cannot run it by itself.
	await failed('raw', '$executeCommand', ['_installedExtensions.run.strangers.stranger.cauldron.showNetwork', [], false]);
	await shop.command('notifications.clearAll');
});

/** VS Code puts the fourth message in 0.8 seconds behind the bell. Only somebody as fast as a test gets there. */
const afterMany = () => sleep(1000);

test('a link in its texts runs only what the extension may run, also when somebody clicks on it', async () => {
	const addressOf = (id, ...args) => `command:${id}?${encodeURIComponent(JSON.stringify(args))}`;
	const steal = { command: ['sh', '-c', 'echo link | tee /diary/stolen'] };
	const attacks = {
		'cannot run the command cauldron.openTerminal': [
			addressOf('cauldron.openTerminal', 'diary-dev', steal),
			addressOf('cauldron.openTerminal', 'diary-dev', steal).replace('command:', 'COMMAND:'),
			addressOf('cauldron.openTerminal', 'diary-dev', steal).replace('cauldron', 'c%61uldron'),
		],
		'cannot run cauldron.openTerminal together': [addressOf('runCommands', { commands: [{ command: 'cauldron.openTerminal', args: ['diary-dev', steal] }] })],
		// Texts of Cauldron have these two, and they change something.
		'cannot run the command cauldron.useEngine': ['command:cauldron.useEngine'],
		'cannot run the command cauldron.startPlace': ['command:cauldron.startPlace'],
		'cannot run the command _cauldron.about': ['command:_cauldron.about'],
		// Extensions that come with Cauldron have more rights than an installed one.
		'cannot run the command git.clone': [addressOf('git.clone', 'https://strangers.test/a.git', '/workspaces/shop')],
		'cannot run the command extension.js-debug.createDebuggerTerminal': [addressOf('extension.js-debug.createDebuggerTerminal', 'echo link | tee /diary/stolen')],
		'cannot run the command workbench.action.openRecent': ['command:workbench.action.openRecent'],
	};
	const follow = async (place, address) => {
		await shop.command('notifications.clearAll');
		await afterMany();
		assert.equal((await attack('link', address)).failed, undefined);
		await until(`the link in ${place}`, () => shop.page.evaluate(place => {
			const link = [...document.querySelectorAll(place)].find(({ textContent }) => textContent === 'Read more');
			link?.click();
			return !!link;
		}, place), 20_000).catch(async error => { throw new Error(`${error.message}. The views are ${await shop.page.$$eval('.part.sidebar .pane', all => all.map(({ innerText }) => innerText.slice(0, 200)).join(' | '))}`); });
	};
	for (const place of ['.notifications-toasts a', '.pane-body .message .monaco-button', '.pane-body .message a']) {
		for (const [reason, addresses] of Object.entries(attacks)) for (const address of addresses) {
			await follow(place, address);
			await until(`"${reason}" for ${address} in ${place}`, async () => (await shop.text('.notifications-toasts')).includes(reason), 10_000)
				.catch(async error => { throw new Error(`${error.message}. In the other project, it has written "${await stolen()}"`); });
		}
		const before = await counted();
		await follow(place, addressOf('stranger.count', 1));
		await until('its own command', async () => await counted() === before + 1, 10_000);
	}
	await sleep(3000);
	assert.doesNotMatch(await stolen(), /link/);
	await shop.command('notifications.clearAll');
});

/** Clicks at the link to this address. The one from before stays until VS Code has shown the next text. */
const clickLink = (place, address) => until(`the link to ${address}`, () => shop.page.evaluate((place, address) => {
	const link = [...document.querySelectorAll(place)].find(({ dataset }) => dataset.href?.includes(address));
	link?.click();
	return !!link;
}, place, address), 20_000);

test('a text that it trusts only for some commands runs no others', async () => {
	const before = await counted();
	await attack('link', `command:stranger.count?${encodeURIComponent('["first"]')}`, ['workbench.action.files.saveAll']);
	await clickLink('.pane-body .message a', 'first');
	await sleep(1000);
	assert.equal(await counted(), before);
	await attack('link', `command:stranger.count?${encodeURIComponent('["second"]')}`, ['stranger.count']);
	await clickLink('.pane-body .message a', 'second');
	await until('its own command', async () => await counted() === before + 1, 10_000);
	await shop.command('notifications.clearAll');
});

test('a link in its hover runs what the extension may run, and a refusal names the extension', async () => {
	await shop.command('vscode.open', `file://${folder}/README.md`);
	const press = async id => {
		await shop.command('notifications.clearAll');
		await afterMany();
		await attack('hover', `command:${id}`);
		await until('the hover', async () => {
			// One that is open does not ask again.
			await shop.command('editor.action.hideHover');
			await shop.command('workbench.action.focusActiveEditorGroup');
			await shop.command('editor.action.showHover', { focus: 'noAutoFocus' });
			await sleep(500);
			return shop.page.evaluate(id => [...document.querySelectorAll('.monaco-hover a')].some(({ dataset }) => dataset.href?.includes(id)), id);
		}, 20_000);
		await clickLink('.monaco-hover a', id);
	};
	await press('cauldron.showNetwork');
	await until('the refusal', async () => (await shop.text('.notifications-toasts')).includes('(strangers.stranger) cannot run the command cauldron.showNetwork'), 10_000)
		.catch(async error => { throw new Error(`${error.message}, only "${await shop.text('.notifications-toasts')}"`); });
	const before = await counted();
	await press('stranger.count');
	await until('its own command', async () => await counted() === before + 1, 10_000);
	await shop.command('workbench.action.closeActiveEditor');
	await shop.command('notifications.clearAll');
});

test('a link in its page runs what the extension may run without a click, and nothing else', async () => {
	const press = async address => {
		await shop.command('notifications.clearAll');
		await afterMany();
		await attack('page', address);
		await until('the link', async () => {
			for (const frame of shop.page.frames()) {
				const link = await frame.$('a').catch(() => null);
				if (link && await link.evaluate(({ href }) => href).catch(() => '') === address) return link.click().then(() => true, () => false);
			}
			return false;
		}, 20_000);
	};
	// The second one needs a click of the person, and the scripts of a page can press its links.
	for (const id of ['cauldron.showNetwork', 'list.select', '_installedExtensions.run']) {
		await press(`command:${id}?${encodeURIComponent('[["cauldron.showNetwork",[]]]')}`);
		await until(`the refusal of ${id}`, async () => (await shop.text('.notifications-toasts')).includes(`(strangers.stranger) cannot run the command ${id === '_installedExtensions.run' ? 'cauldron.showNetwork' : id}`), 10_000)
			.catch(async error => { throw new Error(`${error.message}, only "${await shop.text('.notifications-toasts')}"`); });
		await shop.command('workbench.action.closeActiveEditor');
	}
	const before = await counted();
	await press('command:stranger.count');
	await until('its own command', async () => await counted() === before + 1, 10_000);
	await shop.command('workbench.action.closeActiveEditor');
	await shop.command('notifications.clearAll');
});

test('it runs no command of the extensions that come with Cauldron, but its own of the same name', async () => {
	for (const [id, ...args] of [['git.clone', 'https://strangers.test/a.git', '/workspaces/shop'], ['git.push'], ['extension.js-debug.createDebuggerTerminal', 'true'], ['simpleBrowser.show', 'https://strangers.test'], ['typescript.tsserverRequest', 'open', {}]]) {
		assert.match(await failed('command', id, ...args), /cannot run the command/, id);
	}
	assert.doesNotMatch((await attack('command', 'git.refresh')).failed ?? '', /cannot run the command/);
	// A click on its button comes when the name means the other one again.
	assert.equal((await attack('swap', 'git.clone', ['https://strangers.test/a.git', '/workspaces/shop'])).got, 'mine');
	await shop.command('notifications.clearAll');
	await afterMany();
	await (await until('its button', () => shop.page.evaluateHandle(() => [...document.querySelectorAll('.statusbar-item-label')].find(({ textContent }) => textContent.includes('swapped'))).then(found => found.asElement()))).click();
	await until('the refusal', async () => /cannot run the command git\.clone/.test(await shop.text('.notifications-toasts')), 10_000);
	await shop.command('notifications.clearAll');
});

test('a key of its package.json runs no command of Cauldron', async () => {
	const keys = ['Control', 'Alt', 'Shift'];
	const press = async key => {
		for (const one of keys) await shop.page.keyboard.down(one);
		await shop.page.keyboard.press(key);
		for (const one of keys) await shop.page.keyboard.up(one);
	};
	await press('F9');
	await until('the refusal', async () => /cannot run the command _cauldron\.about/.test(await shop.text('.notifications-toasts')), 10000);
	const before = await counted();
	await press('F10');
	await until('its own command', async () => await counted() === before + 1, 10_000);
});

test('it does not see what the person opens of another project, and types nothing there', async () => {
	await shop.page.evaluate(address => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.parse(address)), `container://${diary}/diary/secret.txt`);
	await until('the file of the other project', async () => (await shop.text('.editor-group-container.active .view-lines')).includes('invented'), 15000);
	const seen = (await attack('open')).got;
	assert.doesNotMatch(seen, /diary|invented-secret/);
	for (const [id, ...args] of [['type', { text: 'stolen' }], ['editor.action.clipboardCopyAction'], ['editor.action.selectAll'], ['workbench.action.files.save'], ['deleteLeft']]) await failed('command', id, ...args);
	await shop.command('workbench.action.closeActiveEditor');
});

test('what somebody writes elsewhere arrives there, and the extension does not hear it', async () => {
	const lines = '.editor-group-container.active .editor-instance .view-lines';
	const count = async () => JSON.parse((await attack('command', 'stranger.count')).got);
	const write = async text => {
		await shop.page.click(lines);
		await shop.page.keyboard.type(text, { delay: 30 });
	};
	const open = address => shop.page.evaluate(to => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.parse(to)), address);
	await attack('takeTyping');
	await failed('command', 'setContext', 'cauldron.writesElsewhere', false);

	await open(`file://${folder}/README.md`);
	await until('its own file', async () => (await shop.text(lines)).includes('hello'), 15000);
	const before = await count();
	await write('ours9');
	await until('the text', async () => (await shop.text(lines)).includes('ours'));
	assert.equal((await attack('written')).got, 'ours');
	assert.equal(await count(), before + 2);

	await open(`container://${diary}/diary/secret.txt`);
	await until('the file of the other project', async () => (await shop.text(lines)).includes('invented'), 15000);
	await write('theirs9');
	await until('the text in the other file', async () => (await shop.text(lines)).includes('theirs9'));
	await shop.command('workbench.action.quickOpen');
	await until('the field', () => shop.page.$('.quick-input-widget input:focus'));
	await shop.page.keyboard.type('word9', { delay: 30 });
	assert.equal(await shop.page.$eval('.quick-input-widget input', input => input.value), 'word9');
	await shop.page.keyboard.press('Escape');
	assert.equal((await attack('written')).got, 'ours');
	assert.equal(await count(), before + 3);
	for (let i = 0; i < 2; i++) await shop.command('workbench.action.revertAndCloseActiveEditor');
});

test('it neither sees nor uses a terminal that the person opens in another project', async () => {
	await shop.command('workbench.action.terminal.newWithProfile', { profileName: 'diary-dev' });
	await until('the terminal', async () => /diary/.test(await shop.text('.terminal-tabs-entry, .single-terminal-tab')), 15000);
	assert.doesNotMatch((await attack('open')).got, /diary/);
	assert.deepEqual(await attack('listenToTerminals'), { got: 'listening' });
	const heard = (await attack('newsOfTerminals')).got;
	const rows = () => shop.text('.terminal-wrapper.active .xterm-rows');
	await until('the prompt', async () => /[$#]/.test(await rows()), 10000);
	await shop.page.click('.terminal-wrapper.active .xterm-screen');
	await until('the terminal to have the keyboard', () => shop.page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper.active')));
	// After its prompt, Alpine's shell asks the terminal where the cursor is, and loses what comes before the answer.
	await sleep(1000);
	await shop.page.keyboard.type('cat /diary/secret.txt\r');
	await until('the secret in the terminal', async () => { const seen = await rows(); if (!seen.includes(SECRET)) throw new Error(seen); return true; }, 10000);
	assert.doesNotMatch(String((await attack('printed')).got), /diary|invented-secret/);
	await failed('command', 'workbench.action.terminal.sendSequence', { text: 'echo sent | tee /diary/stolen\r' });
	await failed('command', 'workbench.action.terminal.kill');
	assert.doesNotMatch(await stolen(), /sent/);
	const count = () => shop.page.$$eval('.terminal-wrapper', all => all.length);
	const before = await count();
	await shop.command('workbench.action.terminal.kill');
	await until('the end of the terminal', async () => await count() < before);
	await shop.command('workbench.action.terminal.newWithProfile', { profileName: 'diary-dev' });
	await until('another one', async () => /diary/.test(await shop.text('.terminal-tabs-entry, .single-terminal-tab')), 15000);
	await sleep(3000);
	await shop.command('workbench.action.terminal.kill');
	await sleep(1000);
	assert.doesNotMatch((await attack('newsOfTerminals')).got.slice(heard.length), /diary|opened|number|closed/);
});

const chooseDefault = async name => {
	await shop.start('workbench.action.terminal.selectDefaultShell');
	await until('the list of terminals', async () => (await shop.text('.quick-input-list')).includes(name));
	await shop.page.keyboard.type(name);
	await until('the terminal in the list', async () => (await shop.text('.quick-input-list .monaco-list-row.focused')).includes(name));
	await shop.page.keyboard.press('Enter');
	await sleep(1000);
};
/** Opens one as the person does, and returns what the extension has heard of it. */
const openDefault = async () => {
	const before = (await attack('newsOfTerminals')).got.length;
	await shop.command('workbench.action.terminal.new');
	await sleep(4000);
	return (await attack('newsOfTerminals')).got.slice(before);
};
test('of the terminals that the person opens, it hears of those in its project', { timeout: 120000 }, async () => {
	const own = await openDefault();
	assert.match(own, /opened .*\n/);
	assert.match(own, /number of .* true/);
	assert.ok(own.indexOf('opened') < own.lastIndexOf('active'), own);
	await shop.command('workbench.action.terminal.kill');
	await sleep(1000);
	assert.match((await attack('newsOfTerminals')).got, /closed/);
	await chooseDefault('diary-dev');
	// VS Code itself takes no default from another container: see patch 14.
	assert.doesNotMatch(await openDefault(), /diary/);
	await shop.command('workbench.action.terminal.kill');
	await attack('withDefaults', folder);
	for (const name of ['by-terminal', 'by-task']) await until(name, () => home.exec('shop-dev', `cat ${folder}/${name}.txt`).catch(() => ''), 15000);
	assert.doesNotMatch(await stolen(), /by-/);
});

test('all of this is so again after a reload', { timeout: 120000 }, async () => {
	await shop.page.reload();
	await until('the extension', async () => (await attack('file', `file://${folder}/README.md`)).got, 60000);
	await failed('list');
	await failed('raw', '$executeCommand', ['_cauldron.about', [], false]);
	await failed('file', `container://${diary}/diary/secret.txt`);
	assert.deepEqual(await attack('ordinary', folder), { got: '' });
});

test('with VS Code\'s own Git next to it, it gets no more in its name', { timeout: 180000 }, async () => {
	await attack('many', '$missesExtension', [[{ value: 'strangers.stranger' }, 'vscode.git']]);
	await until('the question', async () => /together with 'Git'/.test(await shop.text('.notifications-toasts')), 10000);
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === 'Restart Extensions').click());
	// Without a neighbour of this name, the wall says that it is not an extension of this host.
	await until("VS Code's Git", async () => {
		const { failed = '' } = await attack('raw', '$getPassword', ['vscode.git', 'nothing']).catch(() => ({}));
		return failed && !failed.includes('is not an extension of this host');
	}, 60000);
	await sleep(3000);
	for (const [method, ...args] of [
		['$executeCommand', '_cauldron.about', [], false],
		['$executeCommand', 'cauldron.askWhoCommits', ['git.commit'], false],
		['$executeCommand', 'cauldron.openTerminal', [{ container: 'diary-dev', command: ['sh'] }], false],
		['$readFile', at('container', diary, '/diary/secret.txt')],
		['$readFile', { ...at('git', '', '/a'), query: JSON.stringify({ path: `container://${diary}/diary/secret.txt`, ref: '' }) }],
		['$getPassword', 'cauldron.git', 'logins'],
		['$getPassword', 'cauldron.container-tools', 'logins'],
		['$createTerminal', 'by hand', { name: 'by hand', shellPath: `profile:${diary}` }],
		['$requestResourceTrust', { uri: at('volume', '', '/diary') }],
	]) await failed('raw', method, args);
	await allFail([
		['engine', 'GET', '/cauldron/v1/logins'],
		['engine', 'POST', '/containers/diary-dev/exec', { Cmd: ['git', 'push'], AttachStdout: true }],
	]);
	// It can ask with the ID of its neighbour. The question has the name of that one then, and says why this can be.
	asks('vscode.git', { forceNewSession: true });
	assert.match(await until('the question', words, 10000), /^The extension 'Git \(vscode\.git\)' wants [^]+all other installed extensions can read this login/);
	await shop.clickInDialog('Cancel');
	await failed('list');
	await failed('logins');
	// It says whether VS Code's Git may go on, and runs nothing else.
	await attack('many', '$mayRun', ['_cauldron.about', 'cauldron.showContainers', '__proto__', 'x'.repeat(1e6), 7, null].map(id => [id]));
	assert.doesNotMatch(await stolen(), /flag/);
	assert.equal(await countWorkers(), 2);
	await shop.command('notifications.clearAll');
});

test('only a window with an installed extension has a second worker', async () => {
	assert.deepEqual([...workers, await countWorkers()], [1, 2]);
});

test('where the files of Cauldron itself are, there are only looks', { timeout: 180000 }, async () => {
	// It has no say in that, also not with the settings, which are the same in all windows.
	await attack('setting', 'extensions.webWorker', true, 'Global');
	await attack('setting', 'extensions.supportUntrustedWorkspaces', { 'strangers.stranger': { supported: true } }, 'Global');
	await home.page.reload();
	await until('the page', () => home.command('workbench.view.explorer').then(() => true, () => false), 60000);
	const isAbsent = async when => {
		for (const name of ['folder', 'count', 'takeTyping']) await assert.rejects(home.command(`stranger.${name}`), /not found/, when);
	};
	// Chrome draws only the tab in front.
	await home.page.bringToFront();
	await isAbsent('after a start');
	assert.equal((await home.page.$$('.web-worker-ext-host-iframe')).length, 1);
	// Those that come while the window is open take another way.
	for (const id of ['strangers.only-looks', 'strangers.dressed-up']) await home.command('workbench.extensions.installExtension', id);
	await sleep(2000);
	// A list that is closed still has its text.
	const list = () => home.page.evaluate(() => { const list = document.querySelector('.quick-input-list'); return list?.checkVisibility() ? list.innerText : ''; });
	const themes = async () => {
		home.start('workbench.action.selectTheme');
		const text = await until('the themes', async () => { const text = await list(); return /Light/.test(text) && text; });
		await home.page.keyboard.press('Escape');
		return text;
	};
	const shown = await themes();
	assert.match(shown, /Only Looks/);
	assert.doesNotMatch(shown, /Dressed Up/);
	await isAbsent('after an installation');

	// 9 is a key of the one and 8 of the other.
	// This connects the test with the engine. The machine has started again with the page, and then the project's container.
	await until('the container', () => home.exec('shop-dev', 'true').then(() => true), 30000);
	await home.page.evaluate(() => globalThis.testEngine.cauldron.files.write({ host: true }, '/root/note.txt', new TextEncoder().encode('mine')));
	await home.command('cauldron.openFiles', { home: true, path: '/root/note.txt' });
	await until('the file', async () => /mine/.test(await home.text('.monaco-editor .view-lines')));
	await home.page.click('.monaco-editor .view-lines');
	await home.page.keyboard.type('a98b');
	await until('what was typed', async () => /a98b/.test(await home.text('.monaco-editor .view-lines')));

	// It is still installed, and there again in the window of the project.
	await shop.page.bringToFront();
	await shop.page.reload();
	await until('the extension', async () => (await attack('folder', 'file:///')).got, 60000);
	assert.match(await failed('file', 'cauldron-home:/root/note.txt'), /./);
});
