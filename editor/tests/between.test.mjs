// Two projects and the pages of their servers: a page reaches the ports that its container does. With the real machine,
// whose engine decides that, an extension in one project, and Access. preview/test/projects.test.ts has everything that a
// page can try. Build the page first: npm run build:page.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

/** The page of shop, its API in another container of the project, the server of blog, and a container of no project. */
const [SHOP, API, BLOG, MINE] = [7000, 7001, 8099, 8098];
const BLOG_SAYS = /source of blog/;

/** Its view shows its own server, and that shows what it finds at the address. */
const pack = make('between', { contributes: { commands: [{ command: 'between.show', title: 'Show' }] } }, `const vscode = require('vscode');
const server = require('http').createServer((request, response) => {
	response.setHeader('content-type', 'text/html');
	response.end('<p>own server</p><script>const to = new URLSearchParams(location.search).get("to"); fetch(to).then(a => a.text(), error => error.name).then(text => document.body.append("GOT " + text))</script>');
});
const port = new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
exports.activate = ({ subscriptions }) => subscriptions.push(vscode.commands.registerCommand('between.show', async to => {
	const at = async address => (await vscode.env.asExternalUri(vscode.Uri.parse(address))).toString(true);
	const own = await at('http://localhost:' + await port + '/') + '?to=' + encodeURIComponent(to);
	const panel = vscode.window.createWebviewPanel('between', 'Between', 1, { enableScripts: true });
	panel.webview.html = '<p id="view">view</p><p id="kept"></p><iframe src="' + own + '"></iframe><iframe src="' + await at(to) + '"></iframe><iframe referrerpolicy="no-referrer" src="' + await at(to) + '?hidden"></iframe>'
		+ '<script>document.getElementById("kept").append("KEPT " + localStorage.getItem("kept")); localStorage.setItem("kept", "this"); fetch("' + to + '").then(a => a.text(), error => error.name).then(text => document.getElementById("view").append(" FETCHED " + text))</script>';
}));
exports.deactivate = () => server.close();
`);

let home, shop, store;
const test = (name, work) => nodeTest(name, { timeout: 240_000 }, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `failed-${name.replaceAll(/\W+/g, '-')}.png`)).catch(() => {});
		throw error;
	}
});

/** A server that lets everybody read what it says, as those for development do. */
const serve = (port, text) => `printf '%s\\n' '#!/bin/sh' 'while read -r line && [ \${#line} -gt 1 ]; do :; done' 'printf "HTTP/1.1 200 OK\\r\\nAccess-Control-Allow-Origin: *\\r\\nContent-Type: text/html\\r\\nConnection: close\\r\\n\\r\\n<p>${text}</p>"' > /tmp/say; chmod +x /tmp/say; nc -lk -p ${port} -e /tmp/say`;
const engine = (work, ...args) => home.page.evaluate(work, ...args);
/** What shop may do with blog, or with everything. */
const allow = (what, state) => engine(async (what, state) => {
	const { person } = globalThis.testEngine;
	const { lines } = await person.access.get('shop');
	await person.access.change('shop', { id: lines.find(line => line.id === what || line.what === what).id, state });
}, what, state);

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { 'README.md': 'hello\n' });
	await store.install(shop, pack);
	await engine(async own => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: 'blog' });
		await cauldron.files.write({ volume: 'blog' }, '/.cauldron', new TextEncoder().encode(own));
		void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume: 'blog' } })); })();
	}, 'dev:\n  image: alpine:3.20.5\n');
	const running = name => until(`${name} runs`, () => engine(name => globalThis.testEngine.docker.containers.inspect(name).then(({ State }) => State.Running, () => false), name), 120_000);
	await running('blog-dev');
	const start = (container, port, text) => home.exec(container, `(${serve(port, text)}) > /dev/null 2>&1 &`);
	await home.exec('shop-dev', `PATH=$PATH:/opt/cauldron/bin; docker run -d --name shop-api -p ${API}:${API} alpine:3.20.5 sleep 100000; docker run -d --name shop-web -p ${SHOP}:${SHOP} alpine:3.20.5 sleep 100000`);
	// Chrome draws nothing in a hidden tab, and the form waits for that.
	await home.page.bringToFront();
	await home.run('mine', { options: `-p ${MINE}:${MINE}`, ms: 120_000 });
	// The tree shows it a little earlier.
	await running('mine');
	await start('shop-web', SHOP, 'page of shop');
	await start('shop-api', API, 'answer of the API');
	await start('blog-dev', BLOG, 'source of blog');
	await start('mine', MINE, 'my own');
	await until('all ports', async () => {
		const open = await engine(async () => (await globalThis.testEngine.cauldron.network.inspect()).ports.map(({ hostPort }) => hostPort));
		return [SHOP, API, BLOG, MINE].every(port => open.includes(port));
	}, 60_000);
}, { timeout: 480_000 });
after(async () => {
	await home?.close();
	store?.close();
});

const at = port => `http://${port}.${new URL(home.server.origin).host}/`;
const textOf = frame => frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
async function inTab(port, wanted, work) {
	const page = await home.browser.newPage();
	try {
		await page.goto(at(port));
		await until(wanted, async () => (await textOf(page)).includes(wanted), 30_000);
		return await work(page);
	} finally {
		await page.close();
	}
}
/** What a page gets from another port. */
const read = (page, port) => page.evaluate(port => fetch(`http://localhost:${port}/`).then(answer => answer.text(), error => error.name), port);

test('a page of an app has the ports of its project, and no others', () => inTab(SHOP, 'page of shop', async page => {
	assert.match(await read(page, API), /answer of the API/);
	assert.match(await read(page, SHOP), /page of shop/);
	for (let i = 0; i < 5; i++) assert.equal(await read(page, BLOG), 'TypeError');
	assert.equal(await read(page, MINE), 'TypeError');
	// Somebody hears it, and once. The button leads to the place that changes it.
	await shop.page.bringToFront();
	const about = `port ${BLOG} of this PC, which blog publishes`;
	await until('the notice', async () => (await shop.text('.notifications-toasts')).includes(about), 20_000);
	const notices = await shop.page.$$eval('.notifications-toasts .notification-list-item', all => all.map(one => one.innerText));
	assert.equal(notices.filter(text => text.includes(about)).length, 1, notices.join('\n'));
	const [notice] = notices.filter(text => text.includes(about));
	assert.match(notice, /click shop at the top left, then Access\./);
	assert.match(notice, /^Access…$/m);
}));

test('a page of a container without a project has all of them, as with Docker', () => inTab(MINE, 'my own', async page => {
	assert.match(await read(page, SHOP), /page of shop/);
	assert.match(await read(page, BLOG), BLOG_SAYS);
}));

/** What is in the frames of the extension's view. */
async function show(to) {
	await until('the command', () => shop.command('between.show', to).then(() => true), 60_000);
	const all = async () => Promise.all(shop.page.frames().map(async frame => ({ address: frame.url(), from: await frame.evaluate(() => document.referrer).catch(() => ''), text: await textOf(frame) })));
	const found = await until('the view and its frames', async () => {
		const frames = await all();
		const [view, own, other, hidden] = [frames.findLast(({ text }) => /^view FETCHED/.test(text)), frames.findLast(({ text }) => /own server[^]*GOT/.test(text)),
			frames.findLast(({ address, text }) => address === to.replace(/localhost:(\d+)/, `$1.${new URL(home.server.origin).host}`) && text), frames.findLast(({ address, text }) => address.endsWith('?hidden') && text)];
		return view && own && other && hidden && !/Opening the preview/.test(other.text + hidden.text) && { view: view.text, own: own.text, other: other.text, hidden: hidden.text };
	}, 60_000).catch(async error => {
		throw new Error(`${error.message}\n${(await all()).map(({ address, from, text }) => `${address.slice(0, 150)} from ${from.slice(0, 100)}: ${text}`).join('\n')}`);
	});
	await shop.command('workbench.action.closeActiveEditor');
	return found;
}

test('a view of an extension shows its own project, and reads no other', async () => {
	const { view, own, other, hidden } = await show(`http://localhost:${BLOG}/`);
	for (const text of [view, own, other, hidden]) assert.doesNotMatch(text, BLOG_SAYS);
	assert.match(own, /own server[^]*GOT TypeError/);
	assert.match(other, /localhost:8099 belongs to another environment[^]*shop asked for port 8099 of this PC, which belongs to blog\. To allow it, click shop at the top left, then Access\./);
	assert.match(hidden, /belongs to another environment[^]*does not say whose it is/);
	const project = await show(`http://localhost:${API}/`);
	assert.match(project.own, /GOT <p>answer of the API/);
	assert.match(project.other, /answer of the API/);
});

test('Access opens another project, and closes it again', () => inTab(SHOP, 'page of shop', async page => {
	await allow('blog', 'always');
	assert.match(await read(page, BLOG), BLOG_SAYS);
	assert.equal(await read(page, MINE), 'TypeError');
	const { own, other } = await show(`http://localhost:${BLOG}/`);
	assert.match(own, BLOG_SAYS);
	assert.match(other, BLOG_SAYS);
	await allow('blog', 'never');
	// A yes counts for a second.
	await sleep(1500);
	assert.equal(await read(page, BLOG), 'TypeError');
	assert.doesNotMatch((await show(`http://localhost:${BLOG}/`)).own, BLOG_SAYS);
}));

test('a view keeps what it has stored when the container of its project is made again', async () => {
	const container = () => engine(() => globalThis.testEngine.docker.containers.inspect('shop-dev').then(({ Id, State }) => State.Running && Id, () => undefined));
	const before = await container();
	await show(`http://localhost:${API}/`);
	// It goes on without us.
	await engine(() => globalThis.testEngine.cauldron.environments.rebuild('shop').then(events => events.cancel()));
	await until('the new container', async () => { const now = await container(); return now && now !== before; }, 120_000);
	// A terminal is in the new container before the extensions are. They have to start again all the same.
	await shop.command('workbench.action.terminal.new');
	const { view, own, other } = await show(`http://localhost:${API}/`);
	assert.match(view, /KEPT this/);
	// The machine knows the view again.
	assert.match(own, /GOT <p>answer of the API/);
	assert.match(other, /answer of the API/);
});
