// Programs in terminals and tasks that open a page, such as `vite --open`. Whoever has started one has clicked for its
// page, so it opens inside of Cauldron without a question. Everything else asks: see opening.test.mjs and run-page.test.mjs.
// On the real machine, where the browser blocks tabs that nobody has clicked for, as it does for people.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';
import { screenWith } from '../../tests/story/agents-panel.ts';

const FOLDER = '/workspaces/shop';
/** For so long, the browser counts a key as a click, and whatever a test runs in the page as well. */
const CLICK = 6000;
const pack = make('helper', { contributes: { commands: ['write', 'task'].map(name => ({ command: `helper.${name}`, title: name })) } }, `
	const vscode = require('vscode');
	const register = (name, does) => vscode.commands.registerCommand('helper.' + name, does);
	exports.activate = ({ subscriptions }) => subscriptions.push(
		register('write', text => vscode.window.activeTerminal.sendText(text)),
		register('task', async () => { await vscode.tasks.executeTask((await vscode.tasks.fetchTasks()).find(({ name }) => name === 'serve')); }),
	);`);
const files = {
	'.cauldron': 'dev:\n  image: node:24-alpine\n',
	'notes.txt': 'x\n',
	'.vscode/tasks.json': JSON.stringify({ version: '2.0.0', tasks: [{ label: 'serve', type: 'shell', command: 'node serve.js', problemMatcher: [] }] }),
	'.vscode/launch.json': JSON.stringify({ version: '0.2.0', configurations: [{ name: 'Late', type: 'node', request: 'launch', program: `${FOLDER}/late.js`, serverReadyAction: { action: 'openExternally', pattern: 'listening on ([0-9]+)', uriFormat: 'http://localhost:%s/' } }] }),
	'late.js': `const server = require('http').createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('from the late one'); });
const wait = setInterval(() => {
	if (!require('fs').existsSync('/tmp/late')) return;
	clearInterval(wait);
	server.listen(3001, () => console.log('listening on 3001'));
}, 100);
`,
	// As the released ones do it: BROWSER if it is there, and xdg-open otherwise.
	'serve.js': `const fs = require('fs');
const [opener = process.env.BROWSER, ...pages] = process.argv.slice(2);
const server = require('http').createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('from the shop'); });
const open = page => new Promise(done => require('child_process').spawn(opener, [page], { stdio: 'inherit' }).on('close', code => done(console.log('opened with', code))));
const wait = setInterval(() => {
	if (!fs.existsSync('/tmp/ready')) return;
	clearInterval(wait);
	server.listen(3000, async () => { for (const page of pages.length ? pages : ['http://localhost:3000/']) await open(page); });
}, 100);
`,
};
const FAKE_AGENT = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const say = (state) => process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\');
say('idle');
require('node:fs').writeFileSync('/tmp/agent-env', (process.env.CAULDRON_EDITOR || '') + '\\n' + (process.env.BROWSER || ''));
console.log('Stand-in agent ready for prompts');
(async () => {
	for await (const line of require('node:readline').createInterface({ input: process.stdin, output: process.stdout })) {
		if (line.startsWith('open ')) {
			say('working');
			const target = line.slice(5);
			const wait = setInterval(() => {
				if (!require('node:fs').existsSync('/tmp/ready')) return;
				clearInterval(wait);
				const child = spawn(process.env.BROWSER || 'xdg-open', [target], { stdio: 'inherit' });
				child.on('close', code => { console.log('agent opened with ' + code); say('done'); });
			}, 100);
		}
	}
})();
`;
let home, shop, store;
const { open, isOver } = hands(() => shop, FOLDER);
// These go through the other window, so they are no click in this one.
const inside = script => home.exec('shop-dev', script);
const said = () => shop.text('.notifications-toasts');
const tabs = () => home.browser.targets().filter(target => target.type() === 'page').length;
const previews = async (page = 'from the shop') => (await Promise.all(shop.page.frames().map(frame => frame.evaluate(() => document.body?.innerText).catch(() => '')))).filter(text => text === page).length;
const runs = () => until('the program', async () => (await inside('ps -o args')).split('\n').some(line => /node.*serve\.js/.test(line)), 60_000);
const isReady = () => inside('touch /tmp/ready');
const terminal = () => until('a terminal with the keyboard', () => shop.page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper')));

async function enter(line) {
	await shop.command('workbench.action.terminal.focus');
	await terminal();
	await shop.page.keyboard.type(line);
	await shop.page.keyboard.press('Enter');
	await runs();
}
/** Lets the server begin when the click has been long ago, and waits for its page. */
async function opens(question = /wants to open/) {
	const before = tabs();
	await sleep(CLICK);
	await isReady();
	await until('the page inside', () => previews(), 60_000);
	assert.doesNotMatch(await said(), question);
	assert.equal(tabs(), before);
}
async function asks(text) {
	await sleep(CLICK);
	await isReady();
	await sleep(3000);
	await shop.page.bringToFront();
	await until(`the question "${text}"`, async () => (await said()).includes(text), 60_000);
	assert.equal(await previews(), 0);
}
/** The person says yes, so that the next page is not refused. */
async function sayYes() {
	const before = tabs();
	// The notice slides in, and the click would miss.
	await sleep(1000);
	await shop.page.click('.notifications-toasts .monaco-button');
	await until('its tab', () => tabs() > before);
	await shop.page.bringToFront();
}
async function stop() {
	// The brackets keep it from finding its own shell.
	await inside("rm -f /tmp/ready; pkill -f '[s]erve.js'; true");
	await until('the end of the program', async () => !/node.*serve\.js/.test(await inside('ps -o args')), 30_000);
	await shop.command('workbench.action.closeAllEditors');
	// The one of a task takes the first key to close. VS Code waits for the end of its program, which has been already.
	await shop.start('workbench.action.terminal.killAll');
	await until('no terminal', () => shop.page.evaluate(() => !document.querySelector('.part.panel .terminal-wrapper')));
	await shop.command('notifications.clearAll');
}

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare, blocksTabs: true });
	await home.run('other', { options: '-p 8099:8099', command: 'nc -lk -p 8099 -e echo hello', ms: 120_000 });
	shop = await openProject(home, files);
	await store.install(shop, pack);
});
after(async () => {
	await home?.close();
	store?.close();
});
/** With SHOTS=folder, a test that fails leaves a picture. Its server would be in the way of the next one, so it ends in any case. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop?.page.screenshot({ path: path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-').slice(0, 40)}.png`) }).catch(() => {});
		await stop().catch(() => {});
		throw error;
	}
	await stop();
});

test('a command that somebody enters opens its page, and the terminal keeps the keyboard', async () => {
	await enter('node serve.js');
	await opens();
	assert.ok(await shop.page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper')));
});

test('xdg-open does the same, and a second page of the same command asks', async () => {
	await enter('node serve.js xdg-open http://localhost:3000/ http://localhost:3000/second');
	// The question for the second one can be there before anybody has seen the first.
	await opens(/localhost:3000\/(?!second)/);
	await until('the question', async () => (await said()).includes('localhost:3000/second'), 60_000);
	assert.match(await said(), /A program wants to open localhost:3000/);
	await sayYes();
});

test('a task that somebody starts opens its page', async () => {
	await open('notes.txt');
	await shop.page.keyboard.press('F1');
	await shop.page.keyboard.type('Tasks: Run Task');
	// The lists have others that sound like it, also above it.
	const goTo = text => until(text, async () => {
		const chosen = await shop.page.evaluate(() => document.querySelector('.quick-input-widget .monaco-list-row.focused .label-name')?.textContent);
		if (chosen === text) return true;
		await shop.page.keyboard.press('ArrowDown');
	}, 60_000);
	await goTo('Tasks: Run Task');
	await shop.page.keyboard.press('Enter');
	await until('the tasks', async () => (await shop.text('.quick-input-widget .monaco-list')).includes('serve'), 60_000);
	await shop.page.keyboard.type('serve');
	await goTo('serve');
	await shop.page.keyboard.press('Enter');
	await runs();
	await opens();
});

test('what an extension writes into a terminal, or starts as a task, asks', async () => {
	await shop.command('workbench.action.terminal.new');
	await terminal();
	// The click of the person is not for what the extension writes after it.
	await shop.page.keyboard.press('Enter');
	await shop.command('helper.write', 'node serve.js');
	await runs();
	await asks('A program wants to open localhost:3000');
	await sayYes();
	await stop();
	await shop.command('helper.task');
	await runs();
	await asks('A program wants to open localhost:3000');
	await sayYes();
});

test('a page of another project asks, and one of Cauldron never opens', async () => {
	const before = tabs();
	await enter(`node serve.js xdg-open ${home.server.origin}/?project=shop http://localhost:8099/order`);
	await asks('outside of this environment');
	assert.equal(tabs(), before);
});

test('a program that says no terminal asks, and takes no page away from what somebody debugs', async () => {
	await inside('rm -f /tmp/late');
	await open('notes.txt');
	await shop.page.keyboard.press('F5');
	await until('what somebody debugs', async () => (await inside('ps -o args')).includes('late.js'), 60_000);
	await enter('env -u CAULDRON_TERMINAL node serve.js xdg-open http://localhost:3000/');
	await asks('A program wants to open localhost:3000');
	await sayYes();
	await inside('touch /tmp/late');
	await until('the page of what somebody debugs', () => previews('from the late one'), 60_000);
	assert.doesNotMatch(await said(), /wants to open/);
	await shop.start('workbench.action.debug.stop');
	await isOver();
});

test('an agent terminal has CAULDRON_EDITOR and BROWSER, keeps its editor across a reload, and pages it opens ask first', async () => {
	await inside(`cat > /usr/local/bin/claude <<'EOF'\n${FAKE_AGENT}EOF\nchmod +x /usr/local/bin/claude`);
	// Start a server on 3000 so the page belongs to this project; the agent must still ask.
	await inside('node -e "require(\'fs\').writeFileSync(\'/tmp/agent-srv.pid\', String(process.pid)); require(\'http\').createServer((_, r) => r.end(\'from the shop\')).listen(3000)" >/tmp/agent-srv.log 2>&1 &');
	try {
		await until('server on 3000', async () => (await inside('wget -qO- http://127.0.0.1:3000/ 2>/dev/null || true')).includes('from the shop'), 30_000);
		await inside('rm -f /tmp/agent-env');
		await shop.command('cauldron.agents.new', 'claude');
		await screenWith(shop, /Stand-in agent ready for prompts/, 45).catch(async error => {
			const panel = await shop.text('.cauldron-agents').catch(() => '');
			throw new Error(`${error.message}\nPanel text: ${JSON.stringify(panel.slice(0, 400))}`);
		});
		const [agentSocket, agentBrowser] = (await inside('cat /tmp/agent-env')).trim().split('\n');
		assert.match(agentSocket, /^\/tmp\/cauldron-[^/]+\.sock$/);
		assert.equal(agentBrowser, '/opt/cauldron/bin/xdg-open');
		const agentTerm = '.cauldron-agents .terminal-wrapper.active';
		await shop.page.click(agentTerm);
		await shop.page.keyboard.type('open http://localhost:3000/');
		await shop.page.keyboard.press('Enter');
		await asks('A program wants to open localhost:3000');
		await sayYes();

		// Reload the page: the surviving agent keeps the same CAULDRON_EDITOR socket and reaches the reloaded editor.
		await inside('rm -f /tmp/ready');
		await shop.reload();
		await shop.command('workbench.view.cauldron.agents').catch(() => {});
		const survivingTerm = await until('the surviving agent terminal', async () => {
			const active = await shop.page.$(agentTerm);
			if (active) return active;
			const session = await shop.page.$('.cauldron-agents .session');
			if (session) await session.click().catch(() => {});
			return shop.page.$(agentTerm);
		}, 45_000);
		await survivingTerm.click();
		await shop.page.keyboard.type('open http://localhost:3000/');
		await shop.page.keyboard.press('Enter');
		await asks('A program wants to open localhost:3000');
		await sayYes();
	} finally {
		await inside("kill $(cat /tmp/agent-srv.pid 2>/dev/null) 2>/dev/null; rm -f /tmp/agent-srv.pid; pkill -f '[/]usr/local/bin/claude'; true");
		await shop.command('workbench.action.closeAuxiliaryBar').catch(() => {});
	}
});

const answers = async address => (await inside(`node -e "require('net').connect('${address}').on('connect', () => { console.log('answers'); process.exit() }).on('error', e => console.log(e.code))" 2>&1`)).trim();
let addressCount = 0;
async function addressIn(window = shop) {
	const file = `/tmp/editor-address-${++addressCount}`;
	await window.typeInTerminal(`echo "$CAULDRON_EDITOR" > ${file}\r`);
	return until('its editor address', async () => (await inside(`cat ${file} 2>/dev/null; true`)).trim() || undefined, 15_000);
}

test('a first terminal after a reload does not wait for a slow login shell and keeps CAULDRON_EDITOR', async () => {
	await inside(`mkdir -p /etc/profile.d && printf 'sleep 6\n' > /etc/profile.d/slow.sh`);
	try {
		await shop.command('workbench.action.terminal.killAll').catch(() => {});
		await sleep(1000);
		await shop.page.reload();
		await until('the workbench', () => shop.page.evaluate(() => !!globalThis.editor), 60_000);
		const begin = Date.now();
		void shop.command('workbench.action.terminal.new').catch(() => {});
		await until('the prompt', async () => /[#$] *$/m.test(await shop.terminal().catch(() => '')), 60_000);
		const elapsed = Date.now() - begin;
		assert.ok(elapsed < 4500, `first terminal took ${elapsed} ms with a 6 s login shell`);
		const address = await addressIn(shop);
		assert.match(address, /^\/tmp\/cauldron-[^/]+\.sock$/);
		await until('editor-link at that address', async () => (await answers(address)) === 'answers', 30_000);
	} finally {
		await inside('rm -f /etc/profile.d/slow.sh');
	}
});

test('two windows of one project get different editor sockets and both answer, also after the first reloads', async () => {
	await shop.command('workbench.action.terminal.killAll').catch(() => {});
	await shop.command('workbench.action.terminal.new');
	await until('first window prompt', async () => /[#$] *$/m.test(await shop.terminal().catch(() => '')), 30_000);
	const one = await addressIn(shop);
	const other = await home.openWindow('?project=shop');
	try {
		await other.ready();
		await other.command('workbench.action.terminal.new');
		await until('second window prompt', async () => /[#$] *$/m.test(await other.terminal().catch(() => '')), 30_000);
		const two = await addressIn(other);
		assert.match(one, /^\/tmp\/cauldron-[^/]+\.sock$/);
		assert.match(two, /^\/tmp\/cauldron-[^/]+\.sock$/);
		assert.notEqual(one, two);
		await until('both editor sockets to answer', async () => (await answers(one)) === 'answers' && (await answers(two)) === 'answers', 30_000);

		// Reload the first window while the second stays open: the first keeps its stored socket and both still answer.
		await shop.page.bringToFront();
		await shop.reload();
		await shop.command('workbench.action.terminal.killAll').catch(() => {});
		await shop.command('workbench.action.terminal.new');
		await until('reloaded first window prompt', async () => /[#$] *$/m.test(await shop.terminal().catch(() => '')), 30_000);
		assert.equal(await addressIn(shop), one);
		await until('both sockets to answer after reload', async () => (await answers(one)) === 'answers' && (await answers(two)) === 'answers', 30_000);

		await other.page.close();
		await until('closed window socket to stop', async () => (await answers(two)) !== 'answers', 15_000);
		assert.equal(await answers(one), 'answers');
	} finally {
		if (!other.page.isClosed()) await other.page.close().catch(() => {});
		await shop.page.bringToFront().catch(() => {});
	}
});

test('when the stored socket is already in use, editor-link takes another and new terminals and agents get it', async () => {
	const busy = '/tmp/cauldron-busy.sock';
	const previous = await shop.page.evaluate(() => localStorage.getItem('editor socket of shop'));
	await inside(`cat > /usr/local/bin/claude <<'EOF'\n${FAKE_AGENT}EOF\nchmod +x /usr/local/bin/claude`);
	await inside(`rm -f ${busy} && node -e "require('fs').writeFileSync('/tmp/busy.pid', String(process.pid)); require('net').createServer().listen('${busy}')" >/tmp/busy-sock.log 2>&1 &`);
	try {
		await until('busy socket listener', async () => (await answers(busy)) === 'answers', 15_000);
		await shop.page.evaluate((address) => localStorage.setItem('editor socket of shop', address), busy);
		await shop.reload();
		// Wait until editor-link finishes retrying and binds a fresh fallback socket.
		const fallback = await until('fallback editor socket', async () => {
			const files = (await inside('ls /tmp/cauldron-*.sock 2>/dev/null; true')).trim().split('\n').filter(file => file && file !== busy);
			for (const file of files) {
				if ((await answers(file)) === 'answers') return file;
			}
		}, 30_000);
		// Wait for _cauldron.offerEditor to deliver the fallback socket to Terminals, then open a new terminal.
		const terminalSocket = await until('new terminal to get fallback socket', async () => {
			await shop.command('workbench.action.terminal.killAll').catch(() => {});
			await shop.command('workbench.action.terminal.new');
			await until('fallback terminal prompt', async () => /[#$] *$/m.test(await shop.terminal().catch(() => '')), 30_000);
			const addr = await addressIn(shop);
			return addr === fallback ? addr : undefined;
		}, 30_000);
		assert.equal(terminalSocket, fallback);
		assert.notEqual(terminalSocket, busy);
		await inside('rm -f /tmp/agent-env');
		await shop.command('cauldron.agents.new', 'claude');
		await screenWith(shop, /Stand-in agent ready for prompts/, 45);
		const [agentSocket, agentBrowser] = (await inside('cat /tmp/agent-env')).trim().split('\n');
		assert.equal(agentSocket, fallback);
		assert.equal(agentBrowser, '/opt/cauldron/bin/xdg-open');
	} finally {
		await inside(`kill $(cat /tmp/busy.pid 2>/dev/null) 2>/dev/null; rm -f /tmp/busy.pid ${busy}; pkill -f '[/]usr/local/bin/claude'; true`);
		await shop.command('workbench.action.closeAuxiliaryBar').catch(() => {});
		await shop.page.evaluate((value) => (value ? localStorage.setItem('editor socket of shop', value) : localStorage.removeItem('editor socket of shop')), previous).catch(() => {});
	}
});
