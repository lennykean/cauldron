// cauldron-bridge in the page as people open it: a container needs it, the user runs the command that the editor
// shows, and everything works from then on. Build the page first (npm run build:page), and the bridge
// (node ../bridge/build.mjs, on a Mac with "macos").
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const folder = path.join(import.meta.dirname, '../../bridge/dist', { darwin: 'macos', win32: 'windows' }[process.platform] ?? 'linux');
const skip = !fs.existsSync(folder) && `There is no cauldron-bridge in ${folder}`;
/** Pulling an image and starting its first program. */
const PATIENCE = 120_000;

/** A server on this PC, which only the bridge can reach. */
const server = http.createServer((_, response) => response.end('from this PC\n'));
let visits = 0;
server.on('request', () => visits++);

const token = randomUUID().replaceAll('-', '');
let editor, pc, published, bridgePort, bridge;
before(async () => {
	if (skip) return;
	pc = (await listen(server)).port;
	[published, bridgePort] = await Promise.all([freePort(), freePort()]);
	editor = await openPage({ address: '' });
	// What VS Code copies goes here, and not to the clipboard of whoever runs this.
	await editor.page.evaluate(() => { navigator.clipboard.writeText = async text => { globalThis.copied = text; }; });
});
after(async () => {
	server.close();
	await editor?.close();
	await stopBridge();
});

async function listen(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address();
}

async function freePort() {
	const server = net.createServer();
	const { port } = await listen(server);
	server.close();
	return port;
}

const notices = window => window.text('.notification-list-item-message');
/** The entry in the status bar, for example "cauldron-bridge off", or '' while the engine has not answered. */
const status = async window => (await window.text('.statusbar-item[id$="cauldron.bridge"]:not([style*="display: none"]) .statusbar-item-label')).trim();
/** The view of the bridge. It starts again when it was behind another tab. */
const view = () => editor.webview('bridge', 60_000);
/** Whether the bridge is on, as the view says it. */
const state = async () => (await view()).$eval('[role="status"]', element => element.textContent);
const command = async () => (await view()).$$eval('code', all => all.map(e => e.textContent).find(text => text.includes('CAULDRON_BRIDGE_TOKEN')));
const textOfView = async () => (await view()).evaluate(() => document.body.innerText);
const clickInView = async (role, name, options) => (await until(`${name} in the view`, async () => (await view()).$(`::-p-aria([name="${name}"][role="${role}"])`))).click(options);
/** Undefined while the port is closed. */
const fetchPublished = () => fetch(`http://127.0.0.1:${published}/`).then(response => response.text(), () => undefined);
/** Whether nginx in the container answers. */
const isWelcome = text => /Welcome to nginx!/.test(text);

/** Runs a command as in a terminal. Returns what the bridge prints. */
async function startBridge(command) {
	// `env` also understands a variable before the program, and passes its process on. So the PID is that of the bridge.
	bridge = spawn('env', command.split(' '), { env: { ...process.env, PATH: `${folder}:${process.env.PATH}` }, stdio: ['ignore', 'ignore', 'pipe'] });
	let printed = '';
	bridge.stderr.setEncoding('utf8').on('data', text => { printed += text; });
	await until('the bridge to start', () => /Listening on/.test(printed) || (bridge.exitCode !== null && Promise.reject(new Error(printed))));
	return () => printed;
}

async function stopBridge() {
	if (!bridge || bridge.exitCode !== null) return;
	bridge.kill('SIGINT');
	await once(bridge, 'exit');
}

/** Enters a token as after pasting it: line breaks are gone. Three clicks select what is there. */
async function enter(text) {
	// VS Code gives the focus to the view a moment after the click before this one, and nobody is so fast.
	await sleep(1000);
	await clickInView('textbox', 'Token', { count: 3 });
	await editor.page.keyboard.type(text.replaceAll('\n', ''));
	await editor.page.keyboard.press('Enter');
}

test('the editor shows the command, and remembers the address of another bridge', { skip, timeout: PATIENCE }, async () => {
	await until('the entry in the status bar', async () => await status(editor) === 'cauldron-bridge off', 60_000);
	await editor.start('cauldron.turnOnBridge');
	const usual = await until('the command', command, 60_000);
	assert.match(usual, /^CAULDRON_BRIDGE_TOKEN=[0-9a-f]{32} cauldron-bridge --origin \S+$/);
	assert.ok(usual.endsWith(` ${editor.server.origin}`));
	await (await (await view()).$('::-p-text(Already running)')).click();
	await enter('too short');
	await until('the advice', async () => (await textOfView()).includes('At least 16 characters'));
	// Somebody can use the usual port on this PC, so the other tests need a free one.
	await enter(`Listening on ws://127.0.0.1:${bridgePort}/\nToken: ${token}`);
	await until('the address in the view', async () => (await state()).endsWith(` at ws://127.0.0.1:${bridgePort}/`));
	assert.equal(await status(editor), 'cauldron-bridge');
	await clickInView('button', 'Turn Off');
	await until('the switch', async () => await status(editor) === 'cauldron-bridge off' && await state() === 'Off');
});

test('a container that needs the bridge leads the user to the switch', { skip, timeout: 2 * PATIENCE }, async () => {
	await editor.run('web', {
		image: 'nginx:alpine-slim',
		options: `-p ${published}:80`,
		command: `sh -c "until wget -qO- http://host.docker.internal:${pc}/; do sleep 1; done; exec nginx -g 'daemon off;'"`,
		ms: PATIENCE,
	});
	await until('the notice', async () => (await notices(editor)).includes(`web: This app tried to reach this PC (host.docker.internal) on port ${pc}.`), PATIENCE);
	assert.equal(await status(editor), 'cauldron-bridge off');
	await clickInNotice('Turn On…');
	assert.equal(await until('the command', command), `CAULDRON_BRIDGE_TOKEN=${token} cauldron-bridge --origin ${editor.server.origin} --port ${bridgePort} --allow 127.0.0.1`);
	assert.match(await textOfView(), new RegExp(`Not reached[^]*host\\.docker\\.internal:${pc}[^]*web`));
	assert.equal(await fetchPublished(), undefined);
	assert.equal(visits, 0);
});

test('after the user has run the command, containers reach everything, and ports open', { skip, timeout: PATIENCE }, async () => {
	await clickInView('button', 'Copy');
	await startBridge(await until('the copy', () => editor.page.evaluate(() => globalThis.copied)));
	await until('the news', async () => (await state()).startsWith('On at '), 30_000);
	assert.equal(await status(editor), 'cauldron-bridge');
	await until('the visit of the container', () => visits > 0, 30_000);
	await until('its answer', async () => isWelcome(await fetchPublished()), 30_000);
	assert.ok(!(await textOfView()).includes('Not reached'));

	// A second tab of the same browser, with the preview of the port.
	await clickInView('link', `localhost:${published}`);
	const target = await editor.browser.waitForTarget(target => target.type() === 'page' && target.url() === `http://${published}.${new URL(editor.server.origin).host}/`, { timeout: 30_000 });
	const page = await target.page();
	await until('the answer of nginx', async () => isWelcome(await page.evaluate(() => document.body.innerText)));
	await page.close();
	assert.ok(!(await editor.tabs()).includes('Simple Browser'), 'VS Code has followed the link too');
	await editor.page.bringToFront();
});

test('it stays on after a reload, and all windows can turn it off', { skip, timeout: 2 * PATIENCE }, async () => {
	await editor.reload();
	const second = await editor.openWindow();
	for (const window of [editor, second]) {
		await window.page.bringToFront();
		await until('the entry in the status bar', async () => await status(window) === 'cauldron-bridge', 60_000);
	}
	await editor.page.bringToFront();
	// Its tab only comes back if VS Code had time to store it.
	await editor.start('cauldron.showBridge');
	await until('the bridge', async () => (await state()).startsWith('On at '), 30_000);
	const before = visits;
	await editor.command('cauldron.start', 'web');
	await until('another visit', () => visits > before, 60_000);
	await until('the port', async () => isWelcome(await fetchPublished()), 30_000);

	await second.page.bringToFront();
	await second.start('cauldron.turnOffBridge');
	await second.clickInDialog('Turn Off');
	await until('the port to close', async () => await fetchPublished() === undefined);
	await until('the switch', async () => await status(second) === 'cauldron-bridge off');
	await editor.page.bringToFront();
	await until('the switch in the other window', async () => await status(editor) === 'cauldron-bridge off' && await state() === 'Off');
	await second.page.close();
});

test('a bridge with a token of its own can be used too', { skip, timeout: PATIENCE }, async () => {
	await stopBridge();
	const printed = await startBridge(`cauldron-bridge --origin ${editor.server.origin} --port ${bridgePort}`);
	await clickInView('button', 'Turn On');
	await until('the problem', async () => (await textOfView()).includes('Wrong token'), 30_000);
	await enter(printed());
	await until('the bridge', async () => (await state()).startsWith('On at '), 30_000);
	assert.equal(await status(editor), 'cauldron-bridge');
});

async function clickInNotice(name) {
	const button = await until(`the button "${name}"`, async () => {
		for (const button of await editor.page.$$('.notification-list-item .monaco-button')) if (await button.evaluate(e => e.textContent) === name) return button;
	});
	await button.click();
}
