// Python in a project: one click stops a server that runs already, and F5 runs a file. The debugger comes with Cauldron's
// tools. With the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const PATIENCE = 240_000;
const files = {
	'.cauldron': `
dev:
  image: python:3.13-alpine
`,
	'server.py': `from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        text = "Hello " + self.path[1:]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(text.encode())


HTTPServer(("127.0.0.1", 3000), Handler).serve_forever()
`,
	'sum.py': `total = 0
for number in [1, 2, 3]:
    total += number
print("The sum is", total)
`,
};

let home, shop;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await picture(`failed-${name.replaceAll(/\W+/g, '-')}`);
		throw new Error(`${error.message}\n${shop?.log.slice(-15).join('\n').slice(0, 3000)}`, { cause: error });
	}
});
const { open, clickNextTo, standsAt, hasVariable, isOver, isConnected } = hands(() => shop, '/workspaces/shop');

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files);
});
after(() => home?.close());

test('a click is all, if the server runs already', async () => {
	await home.exec('shop-dev', 'cd /workspaces/shop && { python3 server.py < /dev/null > /tmp/server.log 2>&1 & echo $! > /tmp/server.pid; }');
	const ask = name => home.exec('shop-dev', `wget -qO- http://127.0.0.1:3000/${name}`);
	await until('the server', () => ask('you').catch(() => undefined), 30_000);
	await open('server.py');
	const clicked = performance.now();
	await clickNextTo(7);
	await isConnected('server.py');
	console.log(`A click to the connected program: ${Math.round(performance.now() - clicked)} ms`);
	const asked = performance.now();
	const answer = ask('Ada');
	await standsAt(7);
	console.log(`A request to the breakpoint: ${Math.round(performance.now() - asked)} ms`);
	await hasVariable('text', "'Hello Ada'");
	await picture('python-request');
	await shop.press('F5');
	assert.equal((await answer).trim(), 'Hello Ada');
	await shop.command('workbench.action.debug.stop');
	await isOver();
	assert.equal((await ask('you')).trim(), 'Hello you', 'the server goes on without the debugger');
	// Otherwise the click in the next test connects it again: it could use that file.
	await home.exec('shop-dev', 'kill $(cat /tmp/server.pid)');
});

test('F5 says when there is nothing to run, and works again for the next file, whatever happens to the message', async () => {
	await open('.cauldron');
	await shop.press('F5');
	await until('the message', async () => (await shop.text('.notifications-toasts')).includes('nothing here that Cauldron knows how to run'), 20_000);
	await open('sum.py');
	await clickNextTo(3);
	await shop.press('F5');
	await standsAt(3);
	await shop.start('workbench.debug.viewlet.action.removeAllBreakpoints');
	await shop.command('workbench.action.debug.stop');
	await isOver();
	await shop.start('notifications.clearAll');
});

test('F5 runs the file that is open', async () => {
	await shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await open('sum.py');
	await clickNextTo(3);
	const started = performance.now();
	await shop.press('F5');
	await standsAt(3);
	console.log(`F5 to the breakpoint: ${Math.round(performance.now() - started)} ms`);
	await hasVariable('number', 1);
	await picture('python-f5');
	await shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await shop.press('F5');
	await until('what it prints', async () => /The sum is 6/.test(await shop.terminal()));
	await isOver();
});
