// Installed extensions that need one that VS Code brings along: they get VS Code's own, in their worker, and there is
// never a second one for the same project. On the real machine, because only there they start.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const FOLDER = '/workspaces/shop';
const atOnce = { activationEvents: ['*'] };
const packs = {
	// Asks for its API, as many do.
	branches: make('branches', atOnce, `
		const vscode = require('vscode');
		exports.activate = async () => {
			const git = vscode.extensions.getExtension('vscode.git');
			if (!git) return;
			const api = (await git.activate()).getAPI(1);
			let isSaid = false;
			const tell = repository => {
				const say = () => {
					if (isSaid || !repository.state.HEAD) return;
					isSaid = true;
					vscode.window.showInformationMessage('Its branch is ' + repository.state.HEAD.name + ' in ' + api.repositories.length);
				};
				say(); repository.state.onDidChange(say);
			};
			api.repositories.forEach(tell); api.onDidOpenRepository(tell);
		};`),
	// Changes its code while it loads, before it has started.
	changes: make('changes', atOnce, `
		const vscode = require('vscode'), fs = require('fs');
		// While it loads, as Vue does. VS Code's own can start before activate is called, also on a computer.
		const typescript = vscode.extensions.getExtension('vscode.typescript-language-features');
		if (typescript) {
			const file = require.resolve('./dist/extension.js', { paths: [typescript.extensionPath] }), { readFileSync } = fs;
			fs.readFileSync = (...args) => args[0] === file ? 'globalThis.isChanged = true;' + readFileSync(...args) : readFileSync(...args);
		}
		exports.activate = async () => {
			if (!typescript) return;
			await typescript.activate();
			vscode.window.showInformationMessage('Changed: ' + globalThis.isChanged);
		};`),
	// Nobody has this one here.
	hopes: make('hopes', atOnce, `exports.activate = () => { require('vscode').extensions.getExtension('ms-vscode.js-debug'); };`),
	// Somebody wants it for one project and not for another.
	near: make('near', atOnce, "exports.activate = () => { require('vscode').extensions.getExtension('vscode.grunt'); };"),
	// Three that people install one after the other, and one that somebody removes before they have answered.
	...Object.fromEntries([['tasks', 'gulp'], ['words', 'emmet'], ['rows', 'jake'], ['bars', 'jake']].map(([name, wanted]) => [name, make(name, atOnce, `exports.activate = () => { require('vscode').extensions.getExtension('vscode.${wanted}'); };`)])),
	// Says in its manifest that it cannot start without the other one.
	leans: make('leans', { ...atOnce, extensionDependencies: ['vscode.gulp'] }, "exports.activate = () => { require('vscode').window.showInformationMessage('Leans runs'); };"),
	falls: make('falls', { ...atOnce, extensionDependencies: ['vscode.microsoft-authentication'] }),
	// Offers logins, as VS Code's own one for GitHub does.
	offers: make('offers', { activationEvents: ['*'], contributes: { authentication: [{ id: 'by-hand', label: 'By Hand' }] } }, `
		const vscode = require('vscode'), all = [], news = new vscode.EventEmitter();
		vscode.commands.registerCommand('offers.ready', () => true);
		exports.activate = () => vscode.authentication.registerAuthenticationProvider('by-hand', 'By Hand', {
			onDidChangeSessions: news.event,
			getSessions: async () => all,
			createSession: async scopes => { const one = { id: '1', accessToken: 'invented-token-4720', account: { id: 'ada', label: 'ada' }, scopes }; all.push(one); news.fire({ added: [one], removed: [], changed: [] }); return one; },
			removeSession: async () => {},
		});`),
	signs: make('signs', { displayName: 'Signs In', ...atOnce }, `
		const vscode = require('vscode');
		exports.activate = () => vscode.commands.registerCommand('signs.in', (provider, options) => {
			const start = Date.now();
			return vscode.authentication.getSession(provider, ['read'], options).then(session => ({ token: session?.accessToken ?? 'none', ms: Date.now() - start }), error => ({ error: error.message, ms: Date.now() - start }));
		});`),
	// Asks for one that has nothing to do with VS Code, and says which are next to it.
	alone: make('alone', atOnce, `
		const { commands, extensions, window } = require('vscode');
		exports.activate = context => {
			commands.registerCommand('alone.worker', () => context.logUri.path);
			commands.registerCommand('alone.pid', () => process.pid);
			commands.registerCommand('alone.neighbours', () => extensions.all.map(({ id }) => id.toLowerCase()).filter(id => !id.startsWith('by-')).sort());
			window.showInformationMessage('Found: ' + extensions.getExtension('nobody.knows-it'));
		};`),
};
let home, shop, store;

const said = () => shop.text('.notifications-toasts');
const says = async (text, ms = 60_000) => {
	await until(text, async () => (await said()).includes(text), ms).catch(async error => {
		// VS Code shows no new message in the corner while the list of all of them is open.
		const messages = async place => JSON.stringify((await shop.text(`${place} .notification-list-item-message`)).split('\n'));
		const [corner, isOpen] = [await messages('.notifications-toasts'), await shop.page.$eval('.notifications-center', one => one.checkVisibility()).catch(() => false)];
		await shop.start('notifications.showList');
		await sleep(1000);
		const all = await messages('.notifications-center');
		await shop.start('notifications.hideList');
		throw new Error(`${error.message}. In the corner is ${corner}, the list ${isOpen ? 'was open' : 'was closed'} and has ${all}, and its log ends with:\n${shop.log.slice(-15).join('\n')}`);
	});
};
const forget = () => shop.command('notifications.clearAll');
const press = label => shop.page.evaluate(label => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === label).click(), label);
/** Otherwise there would be a number at the extensions for ever, whatever somebody does. */
const isDone = () => until('nobody to want another start', () => shop.page.evaluate(() => ![...document.querySelectorAll('.activitybar .action-label')].some(one => /restart/i.test(one.ariaLabel ?? ''))), 10_000);
/** VS Code's own in the worker of installed extensions. */
const neighbours = () => shop.command('alone.neighbours');
const changed = async () => { await shop.start('workbench.view.scm'); return (await shop.text('.scm-view .monaco-list-row')).match(/wrong\.ts/g)?.length; };
const errors = async () => { await shop.start('workbench.actions.view.problems'); return (await shop.text('.markers-panel .monaco-list-row')).match(/not assignable/g)?.length; };

/** With the button on the page of the extension. The extensions start again for it, if VS Code says so. */
async function switchExtension(name, word) {
	const button = label => shop.page.evaluateHandle(label => [...document.querySelectorAll('.extension-editor .actions-container .action-label')].find(one => one.textContent.trim() === label && one.checkVisibility()), label).then(found => found.asElement());
	await shop.start('extension.open', `by-${name}.${name}`);
	await (await until(`"${word}" to click`, () => button(word))).click();
	const other = word === 'Disable' ? 'Enable' : 'Disable';
	await (await until('what comes next', async () => await button('Restart Extensions') ?? await button(other))).evaluate((element, label) => element.textContent.trim() === label && element.click(), 'Restart Extensions');
}

/** With SHOTS=folder, a test that fails leaves a picture. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		throw error;
	}
});

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, {
		'.cauldron': 'dev:\n  image: node:24-alpine\n',
		'src/wrong.ts': "export const count: number = 'many';\n",
		'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
	});
	await home.exec('shop-dev', `export PATH=$PATH:/opt/cauldron/bin; cd ${FOLDER} && git init -q -b plums && git add . && git -c user.name=Ada -c user.email=ada@example.com commit -qm Begin && echo '// more' >> src/wrong.ts`);
});
after(async () => {
	await home?.close();
	store?.close();
});

test('one that asks for something else than an extension of VS Code does not find it, and nobody is asked', async () => {
	await store.install(shop, packs.alone);
	await says('Found: undefined');
	await sleep(2000);
	assert.doesNotMatch(await said(), /asks for|does not start without|together/);
	assert.deepEqual(await neighbours(), []);
	await forget();
});

test('one that asks for Git gets it when the person agrees, and there is still one Git', async () => {
	await until('the change with ours', changed);
	await store.install(shop, packs.branches);
	await says("'branches' can work together with 'Git'.");
	assert.deepEqual(await neighbours(), []);
	await press('Restart Extensions');
	await says('Its branch is plums in 1');
	await forget();
	assert.deepEqual(await neighbours(), ['vscode.git', 'vscode.git-base']);
	assert.equal(await until('the change', changed, 30_000), 1);
	await isDone();
});

test('one can change the code of TypeScript before it starts, and there is still one TypeScript', async () => {
	await store.install(shop, packs.changes);
	await says("'changes' can work together with 'JavaScript and TypeScript Language Features'.");
	// As in a container that has never had them, with a slow connection. On a computer they are there before any extension runs.
	await shop.page.evaluate(() => {
		const { fetch } = globalThis;
		globalThis.fetch = async (...args) => {
			if (/\/vscode-extensions\/[0-9a-f]+\.zip$/.test(args[0])) await new Promise(done => setTimeout(done, 5000));
			return fetch(...args);
		};
	});
	await home.exec('shop-dev', 'mv ~/.cauldron/vscode-* /tmp/');
	// Until somebody answers, the extension does nothing, so the question must not go away by itself.
	await sleep(12_000);
	assert.match(await said(), /'changes' can work together/);
	await press('Restart Extensions');
	await says('Changed: true');
	await forget();
	await hands(() => shop, FOLDER).open('src/wrong.ts');
	assert.equal(await until('the error', errors, 90_000), 1);
	await isDone();
});

test('its files are there first, also after the extensions have crashed and in a new container', async () => {
	const pid = await shop.command('alone.pid');
	await home.exec('shop-dev', `mkdir /tmp/again; mv ~/.cauldron/vscode-* /tmp/again/; kill -9 ${pid}`);
	await says('Changed: true');
	await forget();
	const container = () => home.page.evaluate(() => globalThis.testEngine.docker.containers.inspect('shop-dev').then(({ Id, State }) => State.Running && Id, () => undefined));
	const before = await container();
	await home.page.evaluate(() => globalThis.testEngine.cauldron.environments.rebuild('shop').then(events => events.cancel()));
	await until('the new container', async () => { const now = await container(); return now && now !== before; }, 120_000);
	await says('Changed: true', 120_000);
	assert.doesNotMatch(await said(), /failed/);
	await forget();
});

test('several at once ask one question, and one that is gone asks nothing', async () => {
	const questions = async () => (await said()).match(/can work together/g)?.length ?? 0;
	for (const name of ['tasks', 'words', 'rows']) await store.install(shop, packs[name]);
	await says("'tasks', 'words', 'rows' can work together with ");
	assert.equal(await questions(), 1);
	await shop.command('workbench.extensions.uninstallExtension', 'by-rows.rows');
	await says("'tasks', 'words' can work together with ");
	assert.equal(await questions(), 1);
	assert.match(await said(), /Extensions restart for this, which ends debugging/);
	await press("Don't Use Together");
	await until('no question', async () => !await questions());
	await sleep(2000);
	assert.equal(await questions(), 0);
});

test('one that somebody has removed does not come back when the extensions start again', async () => {
	// Not one that was here before: that one would still run, and so it would not ask again.
	await store.install(shop, packs.bars);
	await says("'bars' can work together with ");
	await shop.command('workbench.extensions.uninstallExtension', 'by-bars.bars');
	await until('no question', async () => !/'bars'/.test(await said()));
	const before = await shop.command('alone.pid');
	await shop.start('workbench.action.restartExtensionHost');
	await until('another host', async () => ![before, undefined].includes(await shop.command('alone.pid').catch(() => undefined)), 60_000);
	// It would ask a second after its start.
	await sleep(5000);
	assert.doesNotMatch(await said(), /'(rows|bars)'/);
	await forget();
});

test('the person is told the name of one that cannot be there', async () => {
	await store.install(shop, packs.hopes);
	await says("'hopes' asks for 'JavaScript Debugger', which cannot run here.");
	assert.doesNotMatch(await said(), /Restart Extensions/);
	await forget();
});

test('one whose manifest needs another one starts after the question, or says why it cannot', async () => {
	await store.install(shop, packs.leans);
	await says("'leans' can work together with ");
	assert.doesNotMatch(await said(), /reload the window|unknown/);
	await press('Restart Extensions');
	await says('Leans runs');
	assert.ok((await neighbours()).includes('vscode.gulp'));
	await sleep(3000);
	assert.doesNotMatch(await said(), /'(rows|bars)'/, 'somebody has removed these, so no start brings them back');
	await shop.command('workbench.extensions.uninstallExtension', 'by-leans.leans');
	await forget();
	await store.install(shop, packs.falls);
	await says("'falls' does not start without 'Microsoft Account', which cannot run here.");
	await shop.command('workbench.extensions.uninstallExtension', 'by-falls.falls');
	await forget();
});

test('after a reload all of it is there without a question', async () => {
	await shop.reload();
	await says('Its branch is plums in 1', 120_000);
	assert.doesNotMatch(await said(), /asks for|does not start without|together/);
	assert.deepEqual(await neighbours(), ['vscode.git', 'vscode.git-base', 'vscode.typescript-language-features']);
	assert.equal(await until('the change', changed, 30_000), 1);
	await forget();
});

test('ours is back when nobody needs the other one any more', async () => {
	await shop.command('workbench.extensions.uninstallExtension', 'by-branches.branches');
	await shop.reload();
	await until('the answer', () => neighbours().catch(() => undefined), 120_000);
	assert.deepEqual(await neighbours(), ['vscode.typescript-language-features']);
	assert.equal(await until('the change', changed, 60_000), 1);
});

test('after a reload, the list still has the name of one that cannot be there', async () => {
	await shop.command('workbench.extensions.search', '@installed');
	const row = () => shop.text('.extensions-list [data-extension-id="by-hopes.hopes"] .description');
	await until('the reason', async () => (await row()).trim() === 'Part of it does not work here', 60_000).catch(async error => { throw new Error(`${error.message}. It says "${await row()}"`); });
	assert.doesNotMatch(await said(), /JavaScript Debugger/, 'and nobody hears it again');
});

test('nothing changes when the person does not want it, and nobody asks again', async () => {
	// VS Code asks once for each publisher, so there is no question this time.
	await shop.start('workbench.extensions.installExtension', 'by-branches.branches');
	await says("'branches' can work together with 'Git'.");
	await press("Don't Use Together");
	await shop.reload();
	await until('the answer', () => neighbours().catch(() => undefined), 120_000);
	await sleep(5000);
	assert.doesNotMatch(await said(), /together/);
	assert.deepEqual(await neighbours(), ['vscode.typescript-language-features']);
});

test('ours is also back when the other one is only switched off', async () => {
	await shop.command('workbench.extensions.uninstallExtension', 'by-branches.branches');
	await shop.reload();
	await until('the answer', () => neighbours().catch(() => undefined), 120_000);
	await shop.start('workbench.extensions.installExtension', 'by-branches.branches');
	await says("'branches' can work together with 'Git'.");
	await press('Restart Extensions');
	await until("VS Code's Git", async () => (await neighbours().catch(() => [])).includes('vscode.git'), 60_000);
	await switchExtension('branches', 'Disable');
	await until('ours', async () => !(await neighbours().catch(() => ['vscode.git'])).includes('vscode.git'), 60_000);
	assert.equal(await until('the change', changed, 60_000), 1);
	assert.match(await shop.command('alone.worker'), /\/installed\//);
	// VS Code starts it at once, and the other one needs a new start.
	await switchExtension('branches', 'Enable');
	await says("'branches' can work together with 'Git'.");
	await press('Restart Extensions');
	await until("VS Code's Git again", async () => (await neighbours().catch(() => [])).includes('vscode.git'), 60_000);
	assert.equal(await until('the change', changed, 60_000), 1);
});

test('without anybody who offers a login, the person hears it when they want to sign in, and not before', async () => {
	await store.install(shop, packs.signs);
	const signIn = options => shop.command('signs.in', 'microsoft', options);
	const quiet = await until('its command', () => signIn({ silent: true }).catch(() => undefined), 60_000);
	assert.equal(quiet.token, 'none');
	assert.ok(quiet.ms < 3000, `${quiet.ms} ms`);
	await sleep(1000);
	assert.doesNotMatch(await said(), /sign in/);
	assert.match((await signIn({ createIfNone: true })).error, /Nobody here offers a login for microsoft/);
	await says("'Signs In (by-signs.signs)' needs a login with 'microsoft', which Cauldron does not support for extensions yet");
	// Also when it asks again and again.
	await Promise.all(Array.from({ length: 100 }, (_, n) => signIn({ createIfNone: { detail: String(n) } })));
	await shop.command('notifications.showList');
	assert.equal((await shop.text('.notifications-center')).match(/needs a login with/g).length, 1);
	await forget();
});

test('an extension only gets a login when the person agrees to its name', async () => {
	await store.install(shop, packs.offers);
	await until('who offers it', () => shop.command('offers.ready').catch(() => undefined), 60_000);
	const answer = shop.command('signs.in', 'by-hand', { createIfNone: true });
	const words = await until('the question', async () => (await shop.text('.monaco-dialog-box')).match(/The extension '.*' wants to sign in using By Hand/)?.[0]);
	assert.equal(words, "The extension 'Signs In (by-signs.signs)' wants to sign in using By Hand");
	await shop.clickInDialog('Allow');
	assert.equal((await answer).token, 'invented-token-4720');
});

test('an answer can be for one project only, and another project asks for itself', async () => {
	await store.install(shop, packs.near);
	await says("'near' can work together with ");
	await press('Only in This Environment');
	const hasGrunt = async window => (await window.command('alone.neighbours').catch(() => [])).includes('vscode.grunt');
	await until("VS Code's own", () => hasGrunt(shop), 60_000);
	const other = await openProject(home, { '.cauldron': 'dev:\n  image: node:24-alpine\n' }, 240_000, 'garden');
	const saidThere = () => other.text('.notifications-toasts');
	await until('the question', async () => (await saidThere()).includes("'near' can work together with "), 120_000).catch(async error => { throw new Error(`${error.message}. It says "${await saidThere()}"`); });
	assert.equal(await hasGrunt(other), false);
	await other.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === "Don't Use Together").click());
	await shop.reload();
	await until("VS Code's own after a reload", () => hasGrunt(shop), 120_000);
	await sleep(3000);
	assert.doesNotMatch(await said(), /can work together/);
});
