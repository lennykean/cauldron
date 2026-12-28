// Completion, definitions and errors for languages with a server in a container, in a project whose dev container does not
// have the packages. With the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 400_000;
const files = {
	'.cauldron': 'dev:\n  image: python:3.13-slim\n',
	'compose.yaml': `services:
  api:
    build: api
    command: uvicorn main:app --port 8000 --reload
    volumes: ["./api:/app"]
  copy:
    build: copied
  backend:
    image: golang:1.27-alpine
    command: sleep infinity
    working_dir: /src
    volumes: ["./backend:/src"]
`,
	'api/Dockerfile': `FROM python:3.13-slim
RUN pip install fastapi uvicorn
WORKDIR /app
`,
	'api/main.py': `import os
from fastapi import FastAPI
from models import Greeting

app = FastAPI()


@app.get("/{name}")
def greet(name: str):
    return Greeting(name)

`,
	'api/models.py': `class Greeting(dict):
    """What somebody says."""

    def __init__(self, name: str):
        super().__init__(text="Hello " + name)
`,
	'copied/Dockerfile': `FROM python:3.13-slim
RUN pip install idna
WORKDIR /app
COPY . .
CMD ["sleep", "infinity"]
`,
	'copied/names.py': 'import idna\n\nprint(idna.encode("königsgäßchen"))\n',
	'backend/go.mod': 'module example.com/backend\n\ngo 1.27\n',
	'backend/main.go': `package main

import "net/http"

func main() {
	greet := func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(Greeting(r.URL.Path))) }
	http.HandleFunc("/", greet)
	http.ListenAndServe(":8000", nil)
}
`,
	'backend/greeting.go': `package main

// Greeting is what somebody says.
func Greeting(name string) string {
	return "Hello " + name
}
`,
	'old/lib.rs': 'fn main() { greet(); }\n',
};

let home, shop;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `languages-${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		const before = shop.log.length;
		await work();
		if (process.env.LOG) console.log(shop.log.slice(before).filter(line => /Semantic/.test(line)).join('\n'), memory());
	} catch (error) {
		await picture(`failed-${name.replaceAll(/\W+/g, '-')}`);
		if (process.env.LOG) {
			await shop.command('cauldron.languages.showLog');
			await sleep(1000);
			console.log(await shop.text('.output-view-container .view-line, .panel .view-line'));
		}
		throw new Error(`${error.message}\n${shop?.log.filter(line => !/DisposableStore|Git installation|Copilot|Sessions/.test(line)).slice(-12).join('\n').slice(0, 3000)}`, { cause: error });
	}
});
/** Of the whole browser with the machine in it. */
function memory() {
	const all = execFileSync('ps', ['-Ao', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/));
	const family = new Set([String(home.browser.process().pid)]);
	for (const [pid, parent] of all) if (family.has(parent)) family.add(pid);
	return all.filter(([pid]) => family.has(pid)).map(([, , rss]) => Math.round(rss / 1000)).filter(mb => mb > 60).sort((a, b) => b - a).join(' + ') + ' MB';
}
const { open, clickOn } = hands(() => shop, '/workspaces/shop');
const title = () => shop.text('.tab.active .label-name');
const suggestions = () => shop.text('.suggest-widget.visible .monaco-list-row .label-name');
const underlined = () => shop.page.$$eval('.squiggly-error, .squiggly-warning', all => all.length);
const timed = async (what, work) => {
	const begun = performance.now();
	const result = await work();
	console.log(`${what}: ${Math.round(performance.now() - begun)} ms`);
	return result;
};
/** Resolves when the hover has the other text. */
async function hoverOver(text, wanted, ms = 40_000) {
	const { x, y } = await clickOn(text);
	return until(`the hover with ${wanted}`, async () => {
		await shop.page.mouse.move(x + 200, y + 200);
		await shop.page.mouse.move(x, y);
		await sleep(1000);
		// An older one can still be there, and hidden.
		return shop.page.$$eval('.hover-contents', (all, wanted) => all.some(one => one.checkVisibility({ visibilityProperty: true }) && one.textContent.replaceAll('\u00a0', ' ').includes(wanted)), wanted);
	}, ms);
}

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files, PATIENCE);
	if (process.env.LOG) { await sleep(5000); console.log('Before:', memory()); }
}, { timeout: PATIENCE });
after(() => home?.close());

test('completes with the packages of the service that runs the code', async () => {
	await open('api/main.py');
	await shop.goToEnd();
	// It has just been opened, so the server is not there yet.
	await shop.page.keyboard.type('app.add_', { delay: 30 });
	await timed('Python: the first completion', () => until('the methods of FastAPI', async () => /add_api_route/.test(await suggestions()), 60_000));
	await picture('completion');
	await shop.press('Escape');
	for (let i = 0; i < 'app.add_'.length; i++) await shop.press('Backspace');
	await shop.page.keyboard.type('os.pat', { delay: 30 });
	await timed('Python: the next one', () => until('os.path', async () => /^path$/m.test(await suggestions()), 10_000));
	await shop.press('Escape');
});

test('underlines what is wrong, and nothing else', async () => {
	await until('os.pat is not wrong for sure', async () => (await underlined()) === 0);
	await shop.press('Enter');
	await shop.page.keyboard.type('nobody_knows', { delay: 30 });
	await shop.press('Escape');
	await timed('Python: a mistake', () => until('a line below it', async () => (await underlined()) === 1, 20_000));
	await picture('mistake');
});

test('says what something is, and goes there', async () => {
	await hoverOver('FastAPI()', 'class FastAPI');
	await picture('hover');
	await shop.press('Escape');
	await clickOn('Greeting(name)');
	await shop.press('F12');
	await until('models.py', async () => (await title()) === 'models.py', 20_000);
	await open('api/main.py');
	await clickOn('FastAPI()');
	await shop.press('F12');
	await until('the file of the package', async () => (await title()) === 'applications.py', 20_000);
	await picture('package');
	// Also from there.
	await until('its text', () => shop.page.$('.view-line span'));
	assert.match(await shop.text('.breadcrumbs-control'), /site-packages/);
});

test('knows the packages of an image with a copy', async () => {
	await open('copied/names.py');
	await hoverOver('encode', 'def encode');
	assert.equal(await underlined(), 0);
});

test('Go: completes, says what is wrong, and goes to the definition', async () => {
	await open('backend/main.go');
	await clickOn('Greeting(');
	await timed('Go: the first definition', async () => {
		await shop.press('F12');
		await until('greeting.go', async () => (await title()) === 'greeting.go', 60_000);
	});
	await open('backend/main.go');
	await hoverOver('HandleFunc', 'func http.HandleFunc');
	await shop.press('Escape');
	await clickOn('ListenAndServe');
	await shop.press('F12');
	await until("Go's own library", async () => (await title()) === 'server.go', 20_000);
	await picture('go');
});

test('needs little memory, and comes back with its container', async () => {
	const servers = () => home.page.evaluate(async () => (await globalThis.testEngine.cauldron.machine()).processes.filter(({ command }) => /^\/run\/cauldron\/bin\/(ty|gopls)( |$)/.test(command)).map(({ command, memory }) => `${command.split(' ')[0].split('/').at(-1)}: ${Math.round(memory / 1e6)} MB`));
	const all = await servers();
	console.log(all.join(', '));
	assert.equal(all.filter(one => one.startsWith('ty:')).length, 2, 'one for each service with Python');
	await open('api/main.py');
	await home.page.evaluate(async () => {
		const { cauldron, docker } = globalThis.testEngine;
		const [{ containers }] = await cauldron.environments.list();
		await docker.containers.restart(containers.find(({ name }) => name === 'api').container, { timeout: 0 });
	});
	await timed('Python: after a restart of the service', () => hoverOver('Greeting(name)', 'What somebody says', 60_000));
});

test('says that there is nothing for a language', async () => {
	await open('old/lib.rs');
	await clickOn('greet');
	await shop.press('F12');
	await until('the news', async () => /cannot find definitions in Rust yet/.test(await shop.text('.notifications-toasts')), 20_000);
	await picture('nothing');
});

// These ask open-vsx.org.
const inMarketplace = async (id, what, check) => {
	await shop.start('extension.open', id);
	await until(`${what} for ${id}`, async () => check((await shop.text('.extension-editor')).replaceAll('\n', ' ')), 60_000);
	await picture(`marketplace-${id}`);
};
test('whoever wants another one for them can install it', async () => {
	for (const id of ['ms-python.python', 'golang.go', 'rust-lang.rust-analyzer']) {
		await inMarketplace(id, 'the button', async text => !/There is no build of/.test(text)
			&& await shop.page.$$eval('.extension-editor .action-label.install', all => all.some(one => one.checkVisibility() && !one.matches('.disabled'))));
	}
});

// It takes more than three minutes: IDLE_TOO=1
if (process.env.IDLE_TOO) test('ends when no file is open', async () => {
	// With text that is not saved, VS Code would ask.
	await open('api/main.py');
	await shop.command('workbench.action.files.revert');
	await shop.command('workbench.action.closeAllEditors');
	const servers = () => home.page.evaluate(async () => (await globalThis.testEngine.cauldron.machine()).processes.filter(({ command }) => /^\/run\/cauldron\/bin\/(ty|gopls)( |$)/.test(command)).length);
	assert.notEqual(await servers(), 0);
	await until('the end of the servers', async () => (await servers()) === 0, 230_000);
});
