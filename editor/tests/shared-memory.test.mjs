// Can the editor's page share memory with a worker in the offscreen page, where wci will run?
// This uses a tiny extension of its own, written to a temporary folder. It does not need the build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { prepareProfile } from '../../tools/profile.ts';
import { chromePath, workDir } from '../scripts/paths.mjs';

const files = {
	'manifest.json': JSON.stringify({
		manifest_version: 3, name: 'Shared memory test', version: '1',
		background: { service_worker: 'background.js' }, permissions: ['offscreen'],
		cross_origin_opener_policy: { value: 'same-origin' }, cross_origin_embedder_policy: { value: 'credentialless' },
		sandbox: { pages: ['sandboxed.html'] },
	}),
	// Passes one message port from the page to the offscreen page. After that, the two talk directly.
	'background.js': `addEventListener('message', async e => {
		if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Runs containers in workers' });
		const pages = await clients.matchAll({ includeUncontrolled: true });
		pages.find(p => p.url.endsWith('/offscreen.html')).postMessage('port', e.ports);
	});`,
	'offscreen.html': '<!doctype html><script src="offscreen.js"></script>',
	'offscreen.js': `const worker = new Worker('worker.js');
		navigator.serviceWorker.addEventListener('message', e => worker.postMessage('port', e.ports));
		navigator.serviceWorker.startMessages();`,
	'worker.js': `onmessage = ({ ports: [port] }) => {
		port.onmessage = ({ data }) => {
			if (data === 'hello') { port.postMessage('hello'); return; }
			const memory = new Int32Array(data);
			Atomics.store(memory, 0, 42);                                 // the page reads this
			const woken = Atomics.wait(memory, 1, 0, 5000);              // the page ends this
			port.postMessage({ woken, value: Atomics.load(memory, 1) });
		};
	};`,
	'page.html': '<!doctype html><title>page</title>',
	'sandboxed.html': '<!doctype html><script>onmessage = () => parent.postMessage("received", "*"); onmessageerror = () => parent.postMessage("refused", "*"); parent.postMessage("ready", "*");</script>',
};

let browser, page, folder;
before(async () => {
	folder = fs.mkdtempSync(path.join(workDir, 'tmp-shared-memory-'));
	const extension = path.join(folder, 'extension');
	fs.mkdirSync(extension);
	for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(extension, name), content);
	browser = await puppeteer.launch({ executablePath: await chromePath(), headless: true, pipe: true, enableExtensions: true, userDataDir: await prepareProfile(path.join(folder, 'profile')) });
	const { id } = await browser.installExtension(extension);
	page = await browser.newPage();
	await page.goto(`chrome-extension://${id}/page.html`);
});
after(async () => {
	await browser?.close();
	fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

test('a normal page of the extension and a worker in the offscreen page share memory', { timeout: 20000 }, async () => {
	const result = await page.evaluate(async () => {
		const { port1, port2 } = new MessageChannel();
		(await navigator.serviceWorker.ready).active.postMessage('port', [port2]);
		const answer = () => new Promise(resolve => { port1.onmessage = e => resolve(e.data); });

		// Chrome loses shared memory without any error if it is sent while the port is still on its way to the
		// worker. So wait for an answer first.
		port1.postMessage('hello');
		await answer();

		const memory = new Int32Array(new SharedArrayBuffer(8));
		port1.postMessage(memory.buffer);
		while (Atomics.load(memory, 0) !== 42) await new Promise(r => setTimeout(r, 10));
		await new Promise(r => setTimeout(r, 200)); // the worker is waiting by now
		const result = answer();
		Atomics.store(memory, 1, 7);
		Atomics.notify(memory, 1);
		return result;
	});
	assert.deepEqual(result, { woken: 'ok', value: 7 });
});

test('a sandboxed page, where VS Code extensions run, cannot', { timeout: 20000 }, async () => {
	const result = await page.evaluate(() => new Promise(resolve => {
		const frame = document.createElement('iframe');
		frame.allow = 'cross-origin-isolated *';
		frame.src = 'sandboxed.html';
		addEventListener('message', e => {
			if (e.data === 'ready') frame.contentWindow.postMessage(new SharedArrayBuffer(8), '*');
			else resolve(e.data);
		});
		document.body.append(frame);
	}));
	assert.equal(result, 'refused');
});
