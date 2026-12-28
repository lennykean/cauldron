// The network of the page as people open it from their own PC: its server has started cauldron-bridge, and nobody has
// turned anything on. Build the page first (npm run build:page), and the bridge (node ../bridge/build.mjs native).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, until } from './harness.mjs';

const bridge = builtBridge();
const skip = !bridge && 'cauldron-bridge is not built';
/** Pulling an image and starting its first program. */
const PATIENCE = 120_000;

/** A server on this PC, which only the bridge reaches. */
const server = http.createServer((request, response) => {
	visits.push(request.url);
	response.end('from this PC\n');
});
const visits = [];
let editor, pc, published;
before(async () => {
	if (skip) return;
	pc = await listen(server);
	published = await freePort();
	editor = await openPage({ address: '', server: { bridge, allow: ['127.0.0.1'] } });
});
after(async () => {
	server.close();
	await editor?.close();
});

async function listen(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

async function freePort() {
	const unused = net.createServer();
	const port = await listen(unused);
	unused.close();
	return port;
}

const countVisits = path => visits.filter(visit => visit === path).length;

test('a container reaches this PC, and its port is open there', { skip, timeout: 2 * PATIENCE }, async () => {
	await editor.run('web', {
		image: 'nginx:alpine-slim',
		options: `--restart always -p ${published}:80`,
		// It only asks once.
		command: `sh -c "wget -qO- http://host.docker.internal:${pc}/visit && exec nginx -g 'daemon off;'"`,
		ms: PATIENCE,
	});
	await until('the visit', () => countVisits('/visit') === 1, 30_000);
	const answer = await until('nginx', () => fetch(`http://127.0.0.1:${published}/`).then(response => response.text()), 30_000);
	assert.match(answer, /Welcome to nginx!/);
});

test('a container that starts together with the page has the network at once', { skip, timeout: 2 * PATIENCE }, async () => {
	const failed = () => editor.log.filter(line => /could not reach|tried to reach/.test(line));
	await editor.reload();
	await until('another visit', () => countVisits('/visit') === 2, 60_000);
	await until('nginx', () => fetch(`http://127.0.0.1:${published}/`).then(({ ok }) => ok), 30_000);
	assert.deepEqual(failed(), []);
	assert.ok(!(await editor.text('.notification-list-item-message')).includes('tried to reach'));
});

test('a login that comes back to localhost reaches the tool in a project', { skip, timeout: 2 * PATIENCE }, async () => {
	const port = await freePort();
	await editor.command('cauldron.newTerminal');
	// Tools listen like this while they wait for the page on which somebody signs in. The code is in the first line,
	// and the others would push it out of the terminal.
	await editor.typeInTerminal(`cauldron open alpine:3.20.5 sh -c "printf 'HTTP/1.0 200 OK\\r\\n\\r\\nSigned in' | nc -l -p ${port} -s 127.0.0.1 | head -n 1"\r`);
	const tab = await editor.page.browser().newPage();
	await until('the page after the login', () => tab.goto(`http://localhost:${port}/auth/callback?code=42`), PATIENCE);
	assert.equal(await tab.evaluate(() => document.body.innerText), 'Signed in');
	await tab.close();
	await until('the code in the terminal', async () => (await editor.terminal()).includes('GET /auth/callback?code=42 '));
	await until('the port to close', () => fetch(`http://127.0.0.1:${port}/`).then(() => false, () => true));
});
