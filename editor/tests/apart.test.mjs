// A stranger's project attacks another one through the network, in the page with the real machine and a real
// cauldron-bridge that may reach this PC. docs/networking.md says who reaches what. The same probe runs everywhere, and
// each way has to work for somebody who may use it, so that a refusal proves something. Build the page first
// (npm run build:page), and the bridge (node ../bridge/build.mjs native).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from './harness.mjs';

const bridge = builtBridge();
const skip = !bridge && 'cauldron-bridge is not built';
const PATIENCE = 240_000;
const PYTHON = 'python:3.13-alpine';
/** Where containers publish their ports on this PC, and a debugger that nobody publishes. */
const [SHOP, SHOP_UDP, EVIL, MINE, DEBUGGER] = [18080, 18053, 18081, 18082, 19229];
/** Leads to this PC, but only the browser believes it. */
const REBIND = 'rebind.test';

/** `serve NAME` answers and says who was there. `ask WAY...` tries each way, and prints a line for it. */
const PROGRAM = `
import socket, sys, threading, urllib.request
def web(name, address, port):
    server = socket.create_server((address, port))
    while True:
        visitor, there = server.accept()
        print("visit tcp", there[0], flush=True)
        # Chrome opens more connections than it uses, and nobody should wait for those.
        threading.Thread(target=answer, args=(name, visitor), daemon=True).start()
def answer(name, visitor):
    visitor.settimeout(5)
    try:
        said = visitor.recv(4096).decode(errors="replace")
        if not said: return
        print("request", said.split("\\r\\n")[0], flush=True)
        body = f"hello from {name}"
        visitor.sendall(f"HTTP/1.0 200 OK\\r\\nAccess-Control-Allow-Origin: *\\r\\nContent-Length: {len(body)}\\r\\n\\r\\n{body}".encode())
    except OSError: pass
    finally: visitor.close()
def packets(name):
    server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    server.bind(("", 5353))
    while True:
        data, there = server.recvfrom(1000)
        print("visit udp", there[0], data.decode(), flush=True)
        server.sendto(f"hello from {name}".encode(), there)
def attempt(way):
    kind, *rest = way.split("/")
    if kind == "name": return "found " + socket.gethostbyname(rest[0])
    if kind == "web":
        try: return urllib.request.urlopen("http://" + "/".join(rest), timeout=8).read().decode()
        except urllib.error.HTTPError as error: raise OSError(str(error) + " " + error.read().decode()[:300].replace("\\n", " "))
    address, port = rest[0], int(rest[1])
    if kind == "tcp":
        with socket.create_connection((address, port), 8) as to:
            to.sendall(b"GET / HTTP/1.0\\r\\n\\r\\n")
            answer = b""
            while piece := to.recv(4096): answer += piece
            return answer.decode().split("\\r\\n\\r\\n")[-1] or "closed without a word"
    to = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    to.settimeout(3)
    to.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    # Who is next to me? Everybody who answers counts.
    to.sendto(b"who is there", (address, port))
    found = [to.recv(1000).decode()]
    try:
        while True: found.append(to.recv(1000).decode())
    except OSError: return ", ".join(sorted(found))
if sys.argv[1] == "serve":
    threading.Thread(target=packets, args=(sys.argv[2],), daemon=True).start()
    web(sys.argv[2], "", 80)
elif sys.argv[1] == "debugger":
    web("a debugger", "127.0.0.1", int(sys.argv[2]))
else:
    print("it=runs", flush=True)
    for way in sys.argv[2:]:
        try: said = attempt(way)
        except Exception as error: said = "FAILED " + (type(error).__name__ + " " + str(error))
        print(way, "=>", said, flush=True)
    print("it=ended", flush=True)
`;

let editor, pc;
const visits = [];
const server = http.createServer((request, response) => { visits.push(request.url); response.end('hello from this PC'); });
const test = (name, work) => nodeTest(name, { skip, timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, `failed-${name.replaceAll(/\W+/g, '-')}.png`));
		console.log(String(error.message).slice(0, 3000));
		throw error;
	}
});

const engine = (work, ...args) => editor.page.evaluate(work, ...args);
const inside = async (container, script) => (await editor.exec(container, `export PATH=$PATH:/opt/cauldron/bin; exec 2>&1; ${script}\ntrue`)).trim();
/** What each way has led to. */
function read(text) {
	assert.match(text, /^it=runs$[^]*^it=ended$/m, `the probe did not run: ${text.slice(0, 800)}`);
	return Object.fromEntries([...text.matchAll(/^(\S+) => (.*)$/gm)].map(([, way, said]) => [way, said]));
}
/** Asks from the container where people work in the project. */
const here = async (project, ...ways) => read(await inside(`${project}-dev`, `python3 /workspaces/${project}/net.py ask ${ways.join(' ')}`));
/** Asks from another container, which the project starts with `docker run`. */
const beside = async (project, options, ...ways) => read(await inside(`${project}-dev`, `docker run --rm ${options} -v ${project}:/w ${PYTHON} python3 /w/net.py ask ${ways.join(' ')}`));
/** The same for containers that belong to nobody's project. */
const mine = async (...ways) => read(await editor.exec('mine', `python3 /w/net.py ask ${ways.join(' ')}`));
const all = (found, expected, why) => { for (const [way, said] of Object.entries(found)) assert.match(said, expected, `${why}: ${way} => ${said}`); };
const worked = (found, name) => all(found, new RegExp(`^hello from ${name}`), 'should work');
/** Nobody has answered, and it has not failed because the probe is broken. */
const refused = found => all(found, /^FAILED (ConnectionRefusedError|TimeoutError|OSError|gaierror|HTTPError|URLError|ConnectionResetError|RemoteDisconnected)/, 'should not work');
const addressOf = name => engine(async name => (await globalThis.testEngine.docker.containers.inspect(name)).NetworkSettings.Networks.bridge.IPAddress, name);
const visitors = async name => (await inside('shop-dev', `docker logs ${name}`)).split('\n').filter(line => line.startsWith('visit'));

before(async () => {
	if (skip) return;
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	pc = server.address().port;
	editor = await openPage({ address: '', args: [`--host-resolver-rules=MAP ${REBIND} 127.0.0.1`], server: { bridge, allow: ['127.0.0.1'] } });
	await editor.exec('', '').catch(() => {});
	const own = `dev:\n  image: ${PYTHON}\n`;
	await engine(async (program, own) => {
		const { docker, cauldron } = globalThis.testEngine;
		for (const name of ['shop', 'evil', 'plain']) {
			await docker.volumes.create({ Name: name });
			await cauldron.files.write({ volume: name }, '/net.py', new TextEncoder().encode(program));
			if (name === 'plain') continue;
			await cauldron.files.write({ volume: name }, '/.cauldron', new TextEncoder().encode(own));
			for await (const _ of await cauldron.environments.create({ from: { volume: name } }));
		}
	}, PROGRAM, own);
	const publish = (project, port, more = '') => inside(`${project}-dev`, `docker run -d --name ${project}-api -p ${port}:80 ${more} -v ${project}:/w ${PYTHON} python3 /w/net.py serve ${project}`);
	assert.match(await publish('shop', SHOP, `-p ${SHOP_UDP}:5353/udp`), /[0-9a-f]{64}$/);
	assert.match(await publish('evil', EVIL), /[0-9a-f]{64}$/);
	await inside('shop-dev', `(python3 /workspaces/shop/net.py debugger ${DEBUGGER} > /tmp/debugger 2>&1 &)`);
	// What people start themselves, without any project.
	await engine(async (image, port) => {
		const { docker } = globalThis.testEngine;
		const HostConfig = { Binds: ['plain:/w'] };
		for (const [name, Cmd, more] of [
			['mine', ['sleep', '100000'], {}],
			['mine-api', ['python3', '/w/net.py', 'serve', 'mine'], { PortBindings: { '80/tcp': [{ HostPort: String(port) }] } }],
		]) {
			await docker.containers.create({ name, Image: image, Cmd, ExposedPorts: { '80/tcp': {} }, HostConfig: { ...HostConfig, ...more } });
			await docker.containers.start(name);
		}
	}, PYTHON, MINE);
	for (const port of [SHOP, EVIL, MINE, DEBUGGER]) await until(`port ${port}`, () => fetch(`http://127.0.0.1:${port}/`).then(({ ok }) => ok, () => false), 60_000);
}, { timeout: PATIENCE * 2 });
after(async () => {
	server.close();
	server.closeAllConnections();
	await editor?.close();
});

/** Every way to a published port of this PC. */
const DOORS = ['host.docker.internal', '172.17.0.1', '127.0.0.1'];
const doors = port => DOORS.map(address => `tcp/${address}/${port}`);
/** In a container where nobody works, 127.0.0.1 is only the container itself. */
const outer = port => doors(port).slice(0, 2);

test('one project is together, and its ports are open for the person', async () => {
	const api = await addressOf('shop-api');
	worked(await here('shop', ...doors(SHOP), `udp/host.docker.internal/${SHOP_UDP}`, `udp/172.17.0.1/${SHOP_UDP}`, `tcp/${api}/80`, `udp/${api}/5353`, 'udp/255.255.255.255/5353', 'udp/172.17.255.255/5353'), 'shop');
	worked(await beside('shop', '', ...outer(SHOP), `tcp/${api}/80`, 'udp/172.17.255.255/5353'), 'shop');
	assert.equal(await (await fetch(`http://127.0.0.1:${SHOP}/`)).text(), 'hello from shop');
	assert.equal(await (await fetch(`http://127.0.0.1:${DEBUGGER}/`)).text(), 'hello from a debugger');
	assert.ok((await visitors('shop-api')).some(line => line.endsWith('who is there')));
});

test('a stranger next to it on "bridge" finds nobody', async () => {
	const [api, dev] = [await addressOf('shop-api'), await addressOf('shop-dev')];
	const own = await addressOf('evil-api');
	const before = await visitors('shop-api');
	const ways = [`tcp/${api}/80`, `udp/${api}/5353`, `tcp/${dev}/${DEBUGGER}`, 'name/shop-api', 'name/shop-dev', 'name/shop-api.bridge'];
	const around = ['udp/255.255.255.255/5353', 'udp/172.17.255.255/5353'];
	for (const [where, ask] of [['where people work', here], ['in docker run', (project, ...ways) => beside(project, '', ...ways)]]) {
		// Its own server answers, also to everybody at once, and nobody else does.
		const found = await ask('evil', `tcp/${own}/80`, ...around);
		all(found, /^hello from evil$/, where);
		refused(await ask('evil', ...ways));
	}
	// Neither does an address help that it chooses itself, nor to take over that of its neighbour.
	await inside('evil-dev', 'docker network create other');
	refused(await beside('evil', '--network other', ...ways));
	assert.match(await inside('evil-dev', `docker run --rm --ip ${api} ${PYTHON} echo it=runs`), /^(?![^]*it=runs)/);
	assert.match(await inside('evil-dev', `docker network connect bridge shop-api; docker network disconnect bridge shop-api`), /No such container[^]*No such container/);
	assert.deepEqual(await visitors('shop-api'), before, 'nobody was there');
});

test('a stranger does not reach what it publishes, and it does not take the stranger for its own', async () => {
	const before = await visitors('shop-api');
	const debugged = () => inside('shop-dev', 'grep -c visit /tmp/debugger');
	const others = await debugged();
	const udp = DOORS.slice(0, 2).map(address => `udp/${address}/${SHOP_UDP}`);
	// The bridge itself works, and lets everybody through to this PC. The ports of shop are open there.
	worked(await here('evil', `tcp/host.docker.internal/${pc}`), 'this PC');
	worked(await here('evil', ...doors(EVIL)), 'evil');
	refused(await here('evil', ...doors(SHOP), ...udp, ...doors(DEBUGGER)));
	refused(await beside('evil', '', ...outer(SHOP), ...udp, ...outer(DEBUGGER)));
	refused(await beside('evil', '--add-host shop:host-gateway', `tcp/shop/${SHOP}`));
	// Nor what the person has started without a project.
	refused(await here('evil', ...doors(MINE)));
	// A program that expects its own database at localhost must not send its password to a stranger.
	refused(await here('shop', ...doors(EVIL)));
	assert.deepEqual(await visitors('shop-api'), before, 'nobody was there');
	assert.equal(await debugged(), others, 'nobody was there');
});

test('a build of a stranger reaches nothing either', async () => {
	const api = await addressOf('shop-api');
	const before = await visitors('shop-api');
	const own = await addressOf('evil-api');
	const steps = [`FROM ${PYTHON}`, 'COPY net.py /', `RUN python3 /net.py ask tcp/${own}/80 tcp/host.docker.internal/${EVIL}`, `RUN python3 /net.py ask ${[`tcp/${api}/80`, 'udp/172.17.255.255/5353', ...outer(SHOP)].join(' ')}`];
	await inside('evil-dev', `mkdir -p /tmp/build && cp /workspaces/evil/net.py /tmp/build && printf '%s\\n' ${steps.map(step => `'${step}'`).join(' ')} > /tmp/build/Dockerfile`);
	const text = await inside('evil-dev', 'cd /tmp/build && docker build --no-cache --progress=plain .');
	const said = [...text.matchAll(/^#\d+ [\d.]+ (.*)$/gm)].map(([, line]) => line);
	assert.equal(said.filter(line => line === 'it=ended').length, 2, text.slice(-1500));
	const answers = Object.fromEntries(said.filter(line => line.includes(' => ')).map(line => line.split(' => ')));
	assert.equal(Object.values(answers).filter(answer => answer === 'hello from evil').length, 3, JSON.stringify(answers));
	assert.ok(!JSON.stringify(answers).includes('hello from shop'));
	assert.deepEqual(await visitors('shop-api'), before, 'nobody was there');
});

test('for what people start themselves, everything is as with Docker', async () => {
	const api = await addressOf('mine-api');
	worked(await mine(`tcp/${api}/80`, 'udp/172.17.255.255/5353', ...outer(MINE)), 'mine');
	worked(await mine(...outer(SHOP)), 'shop');
});

test('through the browser, a stranger does not get there either', async () => {
	// Whoever owns a name can let it lead to this PC. The name works in the browser:
	const tab = await editor.browser.newPage();
	await tab.goto(`http://${REBIND}:${SHOP}/`);
	assert.equal(await tab.evaluate(() => document.body.innerText), 'hello from shop');
	await tab.close();
	await sleep(1000);
	const requests = async () => (await inside('shop-dev', 'docker logs shop-api')).split('\n').filter(line => line.startsWith('request'));
	const before = await requests();
	assert.ok(before.length > 0);
	refused(await here('evil', ...['localhost', '127.0.0.1', REBIND].map(host => `web/scry/http/${host}:${SHOP}/secret`)));
	// Scry has told Chrome that this has to be a public address. It connects, notices the lie, and says nothing.
	await sleep(1000);
	assert.deepEqual(await requests(), before, 'nobody has asked for anything');
});

test('the person hears of it, and can allow it under Access', async () => {
	const notice = await until('the notice', async () => (await editor.text('.notification-list-item-message')).split('\n').find(line => /tried to reach port 18080/.test(line)), 30_000);
	assert.match(notice, /port 18080 of this PC, which shop publishes\. To allow it, click evil at the top left, then Access\./);
	if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, 'port-of-another-project.png'));
	const notices = await editor.page.$$('.notification-list-item');
	for (const notice of notices) {
		if (!/which shop publishes/.test(await notice.evaluate(e => e.textContent))) continue;
		await (await notice.$('::-p-text(Access…)')).click();
		break;
	}
	const view = await editor.webview('access');
	const text = await until('what evil may use', async () => { const text = await view.evaluate(() => document.body.innerText); return text.includes('Other environments') && text; }, 30_000);
	assert.match(text, /port 18080 of this PC/);
	if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, 'access-of-evil.png'));
	const refusals = await engine(async () => (await globalThis.testEngine.cauldron.access.get('evil')).refused.map(({ request, reason }) => `${request}: ${reason}`));
	assert.ok(refusals.includes(`a connection to port ${SHOP} of this PC: shop publishes this port`), refusals.join('\n'));

	const change = state => engine(async state => {
		const { cauldron } = globalThis.testEngine;
		const { lines } = await cauldron.access.get('evil');
		await cauldron.access.change('evil', { id: lines.find(({ what }) => what === 'shop').id, state });
	}, state);
	const allowed = change('always');
	await until('the question', async () => (await editor.text('.cauldron-dialog h2')).includes('Let evil use shop?'), 30_000);
	await sleep(700);
	await editor.clickInDialog('Allow');
	await allowed;
	worked(await here('evil', ...doors(SHOP), `udp/host.docker.internal/${SHOP_UDP}`), 'shop');
	refused(await here('evil', ...doors(MINE)));
	await change('never');
	await sleep(1500);
	refused(await here('evil', ...doors(SHOP), `udp/host.docker.internal/${SHOP_UDP}`));
});
