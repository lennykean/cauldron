// Run just the backup and restore page. Each browser has an empty profile and a single disposable note.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import puppeteer from 'puppeteer-core';
import { build } from 'vite';
import { startServer } from '../../server/serve.ts';
import { prepareProfile } from '../../tools/profile.ts';
import { chromePath } from '../scripts/paths.mjs';
import { until } from './harness.mjs';

const own = mkdtempSync(join(tmpdir(), 'save-'));
const folder = join(own, 'page');
const root = resolve(import.meta.dirname, '../web');
before(async () => {
	await build({
		root, configFile: false, logLevel: 'warn', worker: { format: 'es' },
		build: {
			target: 'chrome137', outDir: folder,
			rollupOptions: {
				input: [join(root, 'everything.html'), join(root, 'everything-download.ts')],
				output: { entryFileNames: '[name].js' },
			},
		},
	});
	// Like the extension, use its background worker to pass the download. No engine or side panel.
	writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
		manifest_version: 3, name: 'backup and restore test', version: '1',
		background: { service_worker: 'everything-download.js', type: 'module' },
	}));
});
after(() => rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

async function note(page, contents) {
	await page.evaluate(async contents => {
		const root = await navigator.storage.getDirectory();
		const folder = await root.getDirectoryHandle('cauldron', { create: true });
		const file = await folder.getFileHandle('note', { create: true });
		const writer = await file.createWritable();
		await writer.write(contents ?? new Uint8Array(2 << 20));
		await writer.close();
	}, contents);
}

for (const host of ['web', 'extension']) test(`backup and restore in the ${host} page reports a failed read, retries and cancels`, { timeout: 55_000 }, async t => {
	const downloads = join(own, host + '-downloads');
	mkdirSync(downloads);
	const browser = await puppeteer.launch({
		executablePath: await chromePath(), headless: true, pipe: true, enableExtensions: true,
		userDataDir: await prepareProfile(join(own, host)), defaultViewport: { width: 960, height: 760 },
	});
	t.after(() => browser.close());
	t.diagnostic(await browser.version());
	let origin;
	if (host === 'web') {
		const server = await startServer({ folder, port: 0, cache: join(own, 'cache') });
		t.after(() => server.close());
		origin = server.origin;
	} else {
		origin = 'chrome-extension://' + (await browser.installExtension(folder)).id;
	}
	const control = await browser.target().createCDPSession();
	await control.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
	const starts = [];
	control.on('Browser.downloadWillBegin', event => starts.push(event.guid));
	const page = await browser.newPage();
	page.on('pageerror', error => t.diagnostic(error.message));
	const shot = name => process.env.SHOTS && page.screenshot({ path: join(process.env.SHOTS, host + '-' + name + '.png') });
	const status = () => page.evaluate(() => ({
		text: document.querySelector('#state').textContent,
		bad: document.querySelector('#state').hasAttribute('data-bad'),
		choices: !document.querySelector('#choices').hidden,
		busy: !document.querySelector('#progress').hidden,
	}));
	const check = async (name, text, bad) => {
		await until(name, async () => {
			const view = await status();
			return view.choices && !view.busy && view.text;
		});
		const view = await status();
		t.diagnostic(JSON.stringify(view));
		await shot(name);
		assert.match(view.text, text);
		assert.equal(view.bad, bad);
	};
	try {
		await page.goto(origin + '/everything.html');
		await page.waitForSelector('#choices', { visible: true, timeout: 5000 });
		assert.deepEqual(await page.$$eval('#choices button', buttons => buttons.map(button => button.innerText)), ['Download backup', 'Choose backup…']);
		assert.match(await page.$eval('#choices', el => el.innerText), /Suspend checkpoints stay on this device/);
		assert.equal(await page.$eval('#images', input => input.checked), false);
		await note(page, 'one disposable note');
		const worker = await until('the save worker', () => page.workers().find(one => one.url().includes('everything-worker')));
		// Fail only the first read of our file. Both stream transfers and the download are real.
		await worker.evaluate(() => {
			const read = File.prototype.arrayBuffer;
			File.prototype.arrayBuffer = function () {
				if (this.name !== 'note') return read.call(this);
				File.prototype.arrayBuffer = read;
				return Promise.reject(new DOMException('The file changed', 'NotReadableError'));
			};
		});
		await page.click('#save');
		await check('failed', /Backup not saved.*files\/note cannot be read/, true);
		await page.click('#save');
		await check('retry', /^Sent to browser · cauldron-[\d-]+\.tar\.gz$/, false);
		const file = await until('the whole download', () => {
			const entries = readdirSync(downloads);
			return entries.length === 1 && /^cauldron-[\d-]+\.tar\.gz$/.test(entries[0]) ? entries[0] : false;
		});
		assert.deepEqual(readdirSync(downloads), [file]);
		const archive = gunzipSync(readFileSync(join(downloads, file)));
		assert.ok(archive.includes(Buffer.from('files/note\0')));
		assert.ok(archive.includes(Buffer.from('one disposable note')));
		t.diagnostic(`Read ${archive.length} bytes of tar including the note`);

		// Pause after the download starts to let the browser cancel a pending read.
		await note(page, null);
		await worker.evaluate(() => {
			const stream = File.prototype.stream;
			File.prototype.stream = function () {
				if (this.name !== 'note') return stream.call(this);
				File.prototype.stream = stream;
				return new ReadableStream({ start(controller) {
					for (let i = 0; i < 8; i++) controller.enqueue(crypto.getRandomValues(new Uint8Array(65536)));
				} });
			};
		});
		const next = starts.length;
		await page.click('#save');
		const guid = await until('the download to cancel', () => starts[next]);
		await shot('saving');
		await control.send('Browser.cancelDownload', { guid });
		await check('cancelled', /Backup not saved.*cancelled/, true);
	} catch (error) {
		t.diagnostic(JSON.stringify(await status().catch(String)));
		await shot('last');
		throw error;
	}
});
