// The servers that Python projects use, each in a service: Flask, which starts itself again after changes, and gunicorn,
// whose workers share a port. With the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, afterEach, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const PATIENCE = 400_000;
const app = `from flask import Flask

app = Flask(__name__)


@app.get("/<name>")
def greet(name):
    text = "Hello " + name
    return text
`;
const files = {
	'.cauldron': 'dev:\n  image: python:3.13-slim\n',
	'compose.yaml': `services:
  flask:
    build: .
    command: flask run --debug --port 8000
    volumes: ["./flask:/app"]
  gunicorn:
    build: .
    command: gunicorn --workers 2 --bind 127.0.0.1:8000 app:app
    volumes: ["./gunicorn:/app"]
`,
	Dockerfile: `FROM python:3.13-slim
RUN pip install flask gunicorn
WORKDIR /app
`,
	'flask/app.py': app,
	'gunicorn/app.py': app,
};

let home, shop, containers;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `servers-${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await picture(`failed-${name.replaceAll(/\W+/g, '-')}`);
		throw new Error(`${error.message}\n${shop?.log.filter(line => !/DisposableStore|Git installation/.test(line)).slice(-12).join('\n').slice(0, 3000)}`, { cause: error });
	}
});
const { open, clickNextTo, standsAt, hasVariable, isOver, isConnected } = hands(() => shop, '/workspaces/shop');
const ask = (service, name) => home.exec(containers[service], `python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/${name}').read().decode())"`).then(text => text.trim());
const stands = () => shop.page.$('.glyph-margin-widgets [class*="stackframe"]');

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files, PATIENCE);
	containers = await home.page.evaluate(async () => Object.fromEntries((await globalThis.testEngine.cauldron.environments.list())[0].containers.map(({ name, container }) => [name, container])));
}, { timeout: PATIENCE });
after(() => home?.close());
afterEach(async () => {
	await shop?.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await until('the end of all sessions', async () => { await shop?.command('workbench.action.debug.stop'); return isOver(2000).then(() => true, () => false); }, 60_000);
});

async function connect(service) {
	await until(`${service} to run`, () => ask(service, 'you').catch(() => undefined), 60_000);
	await open(`${service}/app.py`);
	const clicked = performance.now();
	await clickNextTo(8);
	await isConnected(service);
	console.log(`${service}: a click to the connected program: ${Math.round(performance.now() - clicked)} ms`);
}

/** Every request stops, whichever worker gets it. */
async function stops(service, name) {
	const answer = ask(service, name);
	await standsAt(8);
	await hasVariable('name', `'${name}'`);
	await shop.press('F5');
	assert.equal(await answer, `Hello ${name}`);
	await until('nobody to stand there', async () => !(await stands()));
}

test('Flask, also after a change', async () => {
	await connect('flask');
	await stops('flask', 'Ada');
	await home.exec(containers['shop-dev'], `sed -i 's/Hello/Bye/' /workspaces/shop/flask/app.py`);
	await until('the next program', async () => {
		// It does not wait for the debugger, so the first request can come too early.
		void ask('flask', 'Bob').catch(() => {});
		await new Promise(resolve => setTimeout(resolve, 1000));
		return stands();
	}, 60_000);
	await hasVariable('name', "'Bob'");
});

test('all workers of gunicorn', async () => {
	await connect('gunicorn');
	for (const name of ['Ada', 'Bob', 'Cid', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal']) await stops('gunicorn', name);
	await picture('gunicorn');
});
