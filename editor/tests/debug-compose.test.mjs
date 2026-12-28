// Python that runs in a service, as in most projects with Compose: the window belongs to another container, which has
// Python but none of the packages. With the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, afterEach, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const PATIENCE = 400_000;
const app = `import os
from fastapi import FastAPI

app = FastAPI()


@app.get("/{name}")
def greet(name: str):
    text = "Hello " + name
    return {"text": text}
`;
const files = {
	'.cauldron': 'dev:\n  image: python:3.13-slim\n',
	'compose.yaml': `services:
  api:
    build: api
    volumes: ["./api:/app"]
    ports: ["8000:8000"]
  copy:
    build: copied
  work:
    build: api
    command: python -m debugpy --listen 0.0.0.0:5678 -m uvicorn main:app --port 8000 --reload
    volumes: ["./work:/app"]
    ports: ["5679:5678"]
`,
	'api/main.py': app,
	'work/main.py': app,
	'work/requirements.txt': 'fastapi\n',
	'copied/app/main.py': app,
	...Object.fromEntries(['api', 'copied'].flatMap(folder => [
		[`${folder}/requirements.txt`, 'fastapi\nuvicorn\ndebugpy\n'],
		[`${folder}/Dockerfile`, `FROM python:3.13-slim
WORKDIR /srv
RUN pip install fastapi uvicorn debugpy
WORKDIR /app
COPY . .
CMD ["uvicorn", "${folder === 'api' ? 'main' : 'app.main'}:app", "--port", "8000", "--reload"]
`],
	])),
};

let home, shop, containers;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `compose-${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await picture(`failed-${name.replaceAll(/\W+/g, '-')}`);
		throw new Error(`${error.message}\n${shop?.log.filter(line => !/DisposableStore|Git installation/.test(line)).slice(-12).join('\n').slice(0, 3000)}`, { cause: error });
	}
});
const { open, clickNextTo, standsAt, hasVariable, isOver, isConnected } = hands(() => shop, '/workspaces/shop');
/** A request from inside the container, as from the front end. The image has no curl. */
const ask = (service, name) => home.exec(containers[service], `python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/${name}').read().decode())"`).then(text => text.trim());
const runs = service => until(`${service} to run`, () => ask(service, 'you').catch(() => undefined), 60_000);
const says = text => until(`"${text}"`, async () => (await shop.page.evaluate(() => [...document.querySelectorAll('.notification-toast, .monaco-dialog-box')].map(one => one.textContent).join('\n'))).includes(text), 40_000);

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files, PATIENCE);
	containers = await home.page.evaluate(async () => Object.fromEntries((await globalThis.testEngine.cauldron.environments.list())[0].containers.map(({ name, container }) => [name, container])));
}, { timeout: PATIENCE });
after(() => home?.close());
afterEach(async () => {
	await shop?.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	// debugpy has a session for each process, and somebody stops one after the other.
	await until('the end of all sessions', async () => { await shop?.command('workbench.action.debug.stop'); return isOver(2000).then(() => true, () => false); }, 60_000);
	await shop?.command('notifications.clearAll');
});

/** Asks, looks at the variable, goes on, and gets the answer. */
async function stops(service, name) {
	const asked = performance.now();
	let answer;
	// A breakpoint needs a moment to get into a program that runs. Then somebody asks again.
	const isThere = until(`${service} to stop at the breakpoint`, async () => {
		if (!answer) (answer = ask(service, name)).then(() => { answer = undefined; }, () => { answer = undefined; });
		return shop.page.$('.glyph-margin-widgets [class*="stackframe"]');
	}, 60_000);
	await isThere;
	await standsAt(9);
	console.log(`${service}: a request to the breakpoint: ${Math.round(performance.now() - asked)} ms`);
	await hasVariable('name', `'${name}'`);
	await picture(service);
	await shop.press('F5');
	assert.equal(await answer, `{"text":"Hello ${name}"}`);
}

test('one click stops a service that uvicorn starts again after changes', async () => {
	await runs('api');
	await open('api/main.py');
	const clicked = performance.now();
	await clickNextTo(9);
	await isConnected('api');
	console.log(`api: a click to the connected program: ${Math.round(performance.now() - clicked)} ms`);
	await stops('api', 'Ada');

	await home.exec(containers['shop-dev'], `sed -i 's/import os/import sys/' /workspaces/shop/api/main.py`);
	await until('the next program', async () => {
		// It does not wait for the debugger, so the first request can come too early.
		void ask('api', 'Bob').catch(() => {});
		await new Promise(resolve => setTimeout(resolve, 1000));
		return shop.page.$('.glyph-margin-widgets [class*="stackframe"]');
	}, 60_000);
	await hasVariable('name', "'Bob'");
});

test('and one whose image has its own copy of the files', async () => {
	await runs('copy');
	await open('copied/app/main.py');
	await clickNextTo(9);
	await isConnected('copy');
	await stops('copy', 'Ada');
});

test('a changed file says that the copy is old', async () => {
	await home.exec(containers['shop-dev'], `echo '# new' >> /workspaces/shop/copied/app/main.py`);
	await clickNextTo(9);
	await until('the reason', () => shop.page.evaluate(() => [...document.querySelectorAll('.view-line span')].some(one => getComputedStyle(one, '::after').content.includes('copy runs an older copy of this file: build it again to stop here'))), 30_000);
	await picture('old');
});

test('F5 goes to the service that runs the file, and says so', async () => {
	await runs('api');
	await open('api/main.py');
	await shop.press('F5');
	await says('api runs main.py already, so the debugger is there now');
	await picture('f5');
	await clickNextTo(9);
	await stops('api', 'Ada');
});

test('launch.json finds a published port', async () => {
	await runs('work');
	const attach = { version: '0.2.0', configurations: [{ name: 'Attach to work', type: 'debugpy', request: 'attach', connect: { host: 'localhost', port: 5679 } }] };
	await home.exec(containers['shop-dev'], `mkdir -p /workspaces/shop/.vscode; echo '${JSON.stringify(attach)}' > /workspaces/shop/.vscode/launch.json`);
	await open('work/main.py');
	await shop.press('F5');
	await until('the debugger', () => shop.page.evaluate(() => document.querySelector('.debug-toolbar')?.checkVisibility()), 40_000);
	await clickNextTo(9);
	await stops('work', 'Ada');
	assert.doesNotMatch(await shop.text('.view-lines'), /cannot stop/);
});

test('and a click finds debugpy in there by itself', async () => {
	await clickNextTo(9);
	await isConnected('work');
	await stops('work', 'Bob');
});
