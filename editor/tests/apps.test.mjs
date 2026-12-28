// Real apps in the page as people open it: each gets its packages from the internet, without cauldron-bridge, and
// shows up in a preview. This needs some minutes. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, until } from './harness.mjs';

/** Pulling an image, installing packages and starting a server. */
const PATIENCE = 900_000;

let editor;
before(async () => { editor = await openPage({ address: '' }); });
after(() => editor?.close());

/** Runs a container that first writes these files into /app, and then runs a script there. */
function runApp(name, { image, port, files, script }) {
	const writeAll = Object.entries(files).map(([path, text]) => `echo ${Buffer.from(text).toString('base64')} | base64 -d > ${path}`);
	const command = `sh -c "mkdir /app; cd /app; ${writeAll.join('; ')}; ${script}"`;
	return editor.run(name, { image, options: `-p ${port}:${port}`, command, ms: PATIENCE });
}

/** Opens a published port in a tab of its own. Until the app answers, there is a page that waits for it. */
async function openTab(port) {
	const page = await editor.browser.newPage();
	await page.goto(editor.server.origin.replace('//', `//${port}.`));
	return page;
}

/** Waits for a text in an element. If it does not come, the error has what the container has printed. */
async function waitForText(page, selector, text, container) {
	try {
		await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), { timeout: PATIENCE, polling: 200 }, selector, text);
	} catch (error) {
		await editor.page.bringToFront();
		await editor.command('cauldron.showLogs', container);
		const logs = await editor.webview('container');
		throw new Error(`${error.message}\n${await logs.evaluate(() => document.body.innerText.slice(-3000))}`);
	}
}

test('a Flask app, with server-sent events', { timeout: PATIENCE }, async t => {
	const app = `
import time
from flask import Flask, Response
app = Flask(__name__)

@app.get("/")
def index():
    return """<h1>Flask says hi</h1><p id="events"></p><script>
        const source = new EventSource("/events"), times = [];
        source.onmessage = ({ data }) => { times.push(performance.now()); document.querySelector("#events").textContent += data + " "; };
        source.onerror = () => source.close();
        window.times = times;
    </script>"""

@app.get("/events")
def events():
    def stream():
        for number in range(5):
            yield f"data: event {number}\\n\\n"
            time.sleep(0.4)
    return Response(stream(), mimetype="text/event-stream")

app.run(host="0.0.0.0", port=5000)
`;
	const start = performance.now();
	await runApp('flask', { image: 'python:3.13-alpine', port: 5000, files: { 'app.py': app }, script: 'pip install --no-cache-dir flask && exec python app.py' });
	const page = await openTab(5000);
	await waitForText(page, 'h1', 'Flask says hi', 'flask');
	t.diagnostic(`the first page was there after ${Math.round((performance.now() - start) / 1000)} s`);
	await waitForText(page, '#events', 'event 0 event 1 event 2 event 3 event 4', 'flask');
	// They have not waited for each other.
	const times = await page.evaluate(() => window.times);
	assert.ok(times.at(-1) - times[0] > 1000, `The events came at ${times}`);
	await page.close();
});

test('Vite, with hot reload', { timeout: PATIENCE }, async t => {
	const files = {
		'index.html': '<!doctype html><title>Vite</title><p id="text"></p><script type="module" src="/main.js"></script>',
		'main.js': `import { text } from './text.js';
			const show = text => { document.querySelector('#text').textContent = text; };
			show(text);
			import.meta.hot.accept('./text.js', module => show(module.text));`,
		'text.js': "export const text = 'first';",
	};
	const start = performance.now();
	await runApp('vite', { image: 'node:22-alpine', port: 5173, files, script: 'npm install --no-audit --no-fund vite && exec npx vite --host 0.0.0.0' });
	const page = await openTab(5173);
	await waitForText(page, '#text', 'first', 'vite');
	t.diagnostic(`the first page was there after ${Math.round((performance.now() - start) / 1000)} s`);
	await page.evaluate(() => { window.mark = 'still the same page'; });

	await editor.page.bringToFront();
	await editor.command('cauldron.openTerminal', 'vite');
	await editor.typeInTerminal('sed -i s/first/second/ /app/text.js; echo done\r');
	await until('the change', async () => /^done$/m.test(await editor.terminal()), 60_000);
	const changed = performance.now();
	await page.bringToFront();
	await waitForText(page, '#text', 'second', 'vite');
	t.diagnostic(`the new text was there after ${Math.round(performance.now() - changed)} ms`);
	assert.equal(await page.evaluate(() => window.mark), 'still the same page');
	await page.close();
});
