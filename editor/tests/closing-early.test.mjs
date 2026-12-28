// Closing or reloading a page twice while the engine is still opening must not count as two crashes;
// crashing the page twice (Page.crash) still holds containers back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { prepareProfile } from '../../tools/profile.ts';
import { chromePath } from '../scripts/paths.mjs';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 120_000;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-closing-early-'));
let editor, port;

const inspect = () => editor.page.evaluate(() => globalThis.testEngine.docker.containers.inspect('app'));
const connect = async () => void await editor.exec('', '').catch(() => {});

before(async () => {
	port = await new Promise(resolve => {
		const server = net.createServer().listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
	editor = await openPage({ address: '?stand-ins', profile, server: { port } });
	await connect();
	await editor.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		for await (const _ of await docker.images.pull('alpine:3.20.5'));
		const { Id } = await docker.containers.create({
			name: 'app',
			Image: 'alpine:3.20.5',
			Cmd: ['sleep', '100000'],
			HostConfig: { RestartPolicy: { Name: 'always' } },
		});
		await docker.containers.start(Id);
	});
	await until('app running', async () => (await inspect()).State.Running, 30_000);
});

after(async () => {
	if (editor) {
		await Promise.race([editor.browser.close().catch(() => {}), sleep(5000)]);
		await editor.server.close().catch(() => {});
	}
	fs.rmSync(profile, { recursive: true, force: true });
});

/** Opens the page and leaves after WebEngine.open has persisted returns/ends, while Cauldron.#open still awaits its answer. */
async function reloadDuringOpening() {
	await editor.page.goto('about:blank');
	const nav = editor.page.goto(`${editor.server.origin}/?stand-ins`);
	await until('opening answer held', () => editor.page.evaluate(() => globalThis.__openingAnswerHeld === true).catch(() => false), 30_000);
	await editor.page.goto('about:blank').catch(() => {});
	await nav.catch(() => {});
}

test('leaving twice while the page opens still brings containers back', { timeout: PATIENCE }, async () => {
	// Hold only the engine worker's reply to the initial open request (id: 1) so we leave deterministically
	// after returns.begin() has written returns/ends and flushed OPFS, but before Cauldron.#open resolves.
	const { identifier } = await editor.page.evaluateOnNewDocument(() => {
		const NativeWorker = globalThis.Worker;
		globalThis.Worker = class extends NativeWorker {
			constructor(url, options) {
				super(url, options);
				if (options?.name === 'engine') {
					const proto = Object.getOwnPropertyDescriptor(NativeWorker.prototype, 'onmessage');
					Object.defineProperty(this, 'onmessage', {
						configurable: true,
						set(handler) {
							proto.set.call(this, function (event) {
								if (event?.data?.type === 'answer' && event.data.id === 1) {
									globalThis.__openingAnswerHeld = true;
									return;
								}
								return handler?.call(this, event);
							});
						},
						get() { return proto.get.call(this); },
					});
				}
			}
		};
	});
	try {
		await reloadDuringOpening();
		await reloadDuringOpening();
	} finally {
		await editor.page.removeScriptToEvaluateOnNewDocument(identifier);
	}

	await editor.page.goto(`${editor.server.origin}/?stand-ins`);
	await editor.ready();
	await connect();
	await until('app running after two early reloads', async () => (await inspect()).State.Running, 30_000);
	const state = (await inspect()).State;
	assert.equal(state.Running, true);
	assert.equal(state.Error, '');
});

/**
 * Opens the saved profile in a fresh Chromium process, waits until WebEngine.open has flushed returns/ends,
 * and either kills the renderer process with SIGKILL (no pagehide) or navigates away cleanly before closing.
 */
async function reopenAndEnd(origin, { crash, attempt }) {
	const browser = await puppeteer.launch({
		executablePath: await chromePath(),
		headless: process.env.HEADED !== '1',
		userDataDir: await prepareProfile(profile),
		pipe: true,
		defaultViewport: { width: 1400, height: 900 },
		args: ['--no-first-run', '--no-default-browser-check', '--disable-component-update', '--disable-background-networking', '--window-size=1400,900'],
	});
	let nav;
	try {
		const [page] = await browser.pages();
		await page.evaluateOnNewDocument(() => {
			if (location.search.includes('stand-ins')) {
				addEventListener('pagehide', () => {
					const count = Number(localStorage.getItem('__closingEarlyPagehide') || '0') + 1;
					localStorage.setItem('__closingEarlyPagehide', String(count));
				});
			}
			const NativeWorker = globalThis.Worker;
			globalThis.Worker = class extends NativeWorker {
				constructor(url, options) {
					super(url, options);
					if (options?.name === 'engine') {
						const proto = Object.getOwnPropertyDescriptor(NativeWorker.prototype, 'onmessage');
						Object.defineProperty(this, 'onmessage', {
							configurable: true,
							set(handler) {
								proto.set.call(this, function (event) {
									if (event?.data?.type === 'answer' && event.data.id === 1) globalThis.__engineOpened = true;
									return handler?.call(this, event);
								});
							},
							get() { return proto.get.call(this); },
						});
					}
				}
			};
		});
		nav = page.goto(`${origin}/?stand-ins`).catch(() => {});
		await until('engine opened', () => page.evaluate(() => globalThis.__engineOpened === true).catch(() => false), 30_000);
		if (crash) {
			const session = await page.createCDPSession();
			await session.send('Inspector.enable');
			const { targetInfo } = await session.send('Target.getTargetInfo');
			const pageTargetId = targetInfo.targetId;
			assert.ok(pageTargetId, 'expected targetId for the test page');
			const browserSession = await browser.target().createCDPSession();
			await browserSession.send('Target.setDiscoverTargets', { discover: true });
			const crashed = new Promise(resolve => {
				page.once('error', () => resolve('pageerror'));
				session.once('Inspector.targetCrashed', () => resolve('Inspector.targetCrashed'));
				const onTargetCrashed = event => {
					if (event?.targetId === pageTargetId) {
						browserSession.off('Target.targetCrashed', onTargetCrashed);
						resolve(`Target.targetCrashed:${pageTargetId}`);
					}
				};
				browserSession.on('Target.targetCrashed', onTargetCrashed);
			});
			const browserPid = browser.process()?.pid;
			const { processInfo } = await browserSession.send('SystemInfo.getProcessInfo');
			const browserEntry = processInfo.find(p => p.type === 'browser');
			assert.equal(browserEntry?.id, browserPid, 'process list must belong to this test browser instance');
			const renderers = processInfo.filter(p => p.type === 'renderer' && Number.isInteger(p.id) && p.id > 0 && p.id !== browserPid);
			assert.ok(renderers.length > 0, 'expected at least one renderer process of this browser before crashing');
			const t0 = performance.now();
			for (const renderer of renderers) {
				process.kill(renderer.id, 'SIGKILL');
			}
			const signal = await Promise.race([crashed, sleep(5000).then(() => null)]);
			const signalMs = Math.round(performance.now() - t0);
			const evalOutcome = await Promise.race([
				page.evaluate(() => true).then(
					() => 'alive',
					error => `rejected:${error instanceof Error ? error.message : String(error)}`,
				),
				sleep(1000).then(() => 'timeout'),
			]);
			const cdpEval = await Promise.race([
				session.send('Runtime.evaluate', { expression: 'true' }).then(
					() => 'alive',
					error => `rejected:${error instanceof Error ? error.message : String(error)}`,
				),
				sleep(1000).then(() => 'timeout'),
			]);
			console.log('CLOSING_EARLY', JSON.stringify({ attempt, mode: 'crash', browserPid, targetId: pageTargetId, renderers: renderers.map(r => r.id), signal, signalMs, evalOutcome, cdpEval }));
			assert.ok(signal, 'expected renderer crash event for this page before closing the browser');
			assert.notEqual(evalOutcome, 'alive', 'crashed page must not evaluate script before browser teardown');
			assert.notEqual(cdpEval, 'alive', 'crashed page CDP Runtime.evaluate must not succeed before browser teardown');
			await sleep(250);
			return { signal, signalMs, evalOutcome, cdpEval };
		}
		const t0 = performance.now();
		// Navigate to a lightweight same-origin static file so pagehide fires on /?stand-ins and we can verify
		// localStorage synchronously on the same origin before closing the browser.
		await page.goto(`${origin}/icon.svg`);
		const pagehideCount = await page.evaluate(() => localStorage.getItem('__closingEarlyPagehide'));
		const navMs = Math.round(performance.now() - t0);
		console.log('CLOSING_EARLY', JSON.stringify({ attempt, mode: 'clean-navigation', pagehideCount, navMs }));
		assert.equal(pagehideCount, String(attempt), `expected pagehide count ${attempt} after clean navigation ${attempt}`);
		await sleep(250);
		return { signal: 'clean-navigation', pagehideCount, navMs };
	} finally {
		await Promise.race([browser.close().catch(() => {}), sleep(10_000)]);
		await Promise.race([nav, sleep(1000)]);
	}
}

test('two normal navigations right after opening keep containers running', { timeout: PATIENCE }, async () => {
	await until('app running before normal navigations', async () => (await inspect()).State.Running, 30_000);
	await editor.page.evaluate(() => localStorage.removeItem('__closingEarlyPagehide'));
	const origin = editor.server.origin;
	await editor.page.goto('about:blank');
	await editor.browser.close();
	const server = editor.server;
	editor = undefined;

	const results = [];
	try {
		results.push(await reopenAndEnd(origin, { crash: false, attempt: 1 }));
		results.push(await reopenAndEnd(origin, { crash: false, attempt: 2 }));
	} finally {
		await server.close().catch(() => {});
	}
	assert.deepEqual(results.map(r => r.pagehideCount), ['1', '2'], 'both normal navigations must fire pagehide');

	editor = await openPage({ address: '?stand-ins', profile, server: { port } });
	await connect();
	await until('app running after two normal navigations', async () => (await inspect()).State.Running, 30_000);
	const state = (await inspect()).State;
	assert.equal(state.Running, true);
	assert.equal(state.Error, '');
});

test('ending the page by force twice keeps containers off', { timeout: PATIENCE }, async () => {
	// Start from a clean close so both crashes happen right after opening, well inside the 10 s trial window.
	if (!editor) {
		editor = await openPage({ address: '?stand-ins', profile, server: { port } });
		await connect();
	}
	await until('app running before forced crashes', async () => (await inspect()).State.Running, 30_000);
	await editor.page.evaluate(() => localStorage.removeItem('__closingEarlyPagehide'));
	const origin = editor.server.origin;
	await editor.page.goto('about:blank');
	await editor.browser.close();
	const server = editor.server;
	editor = undefined;

	const signals = [];
	try {
		signals.push((await reopenAndEnd(origin, { crash: true, attempt: 1 })).signal);
		signals.push((await reopenAndEnd(origin, { crash: true, attempt: 2 })).signal);
	} finally {
		await server.close().catch(() => {});
	}
	assert.equal(signals.length, 2, 'must observe both renderer crashes');

	editor = await openPage({ address: '?stand-ins', profile, server: { port } });
	await connect();
	await until('app held back after two forced crashes', async () => (await inspect()).State.Error.includes('broke twice'), 30_000);
	const pagehideCount = await editor.page.evaluate(() => localStorage.getItem('__closingEarlyPagehide'));
	assert.equal(pagehideCount, null, 'forced renderer crashes must not fire pagehide');
	const state = (await inspect()).State;
	assert.equal(state.Running, false);
	assert.match(state.Error, /stays off, because Cauldron broke twice right after starting it/);
});
