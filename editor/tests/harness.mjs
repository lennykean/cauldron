// Opens the editor in Chrome for Testing: headless, with a temporary profile that is deleted afterwards.
//   openEditor()  VS Code with a demo container that has files in memory, as an extension or as a web page
//   openPage()    the page that people open, with the engine. Build it first: npm run build:page
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { build } from 'vite';
import { startServer } from '../../server/serve.ts';
import { prepareProfile } from '../../tools/profile.ts';
import { chromePath, distDir, testExtensionDir, workDir } from '../scripts/paths.mjs';

const isMac = process.platform === 'darwin';
const ctrlOrCmd = isMac ? 'Meta' : 'Control';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** In milliseconds. */
const LONG = 15_000;

/**
 * Calls `check` until it returns something truthy. Says how long that took if it was long: a test with much patience
 * should not hide that something has become slow.
 *
 * @template T
 * @param {string} what
 * @param {() => T | Promise<T>} check
 * @returns {Promise<Exclude<NonNullable<T>, false | '' | 0>>}
 */
export async function until(what, check, ms = 15000) {
	const begun = Date.now(), end = begun + ms;
	let last;
	for (;;) {
		try {
			const value = await check();
			if (value) {
				if (Date.now() - begun > LONG) console.log(`waited ${Math.round((Date.now() - begun) / 1000)} s for ${what}`);
				return /** @type {any} */ (value);
			}
		} catch (e) { last = e; }
		if (Date.now() > end) throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ''}`);
		await sleep(100);
	}
}

/**
 * For a step of the start. While other programs keep the drive busy, that can take minutes. With a quiet drive, a step that
 * takes 30 s hangs.
 *
 * @template T
 * @param {import('puppeteer-core').Page} page
 * @param {string} what
 * @param {() => T | Promise<T>} check
 */
export async function untilStarted(page, what, check) {
	let drive = 0;
	for (const began = Date.now(); ;) {
		try {
			return await until(what, check, 30_000);
		} catch (e) {
			const waited = Date.now() - began;
			drive = Math.max(drive, await page.evaluate(askDrive).catch(() => 0));
			if (drive < 100 || waited > 180_000) throw new Error(`${e.message} after ${Math.round(waited / 1000)} s, and the drive needs ${drive} ms for one name`);
		}
	}
}

/** How long the browser takes to write one name. A start needs many of those. This runs in the page. */
async function askDrive() {
	const [top, began] = [await navigator.storage.getDirectory(), performance.now()];
	// The engine ignores this name.
	await top.getDirectoryHandle('names-filler-test', { create: true });
	await top.removeEntry('names-filler-test');
	return Math.round(performance.now() - began);
}

let engineClient;
/** engine-client.ts as one script, which sets `testEngine`. */
const buildEngineClient = () => engineClient ??= build({
	configFile: false,
	logLevel: 'warn',
	resolve: { alias: { '@cauldron/api-client': path.join(import.meta.dirname, '../../extension/api-client/src/index.ts') } },
	build: { write: false, minify: false, lib: { entry: path.join(import.meta.dirname, 'engine-client.ts'), formats: ['iife'], name: 'testEngine' } },
}).then(([{ output: [{ code }] }]) => `${code}\nglobalThis.testEngine = testEngine;`);

/** Puppeteer starts Chrome with these, so a tab in the background runs as fast as one in front. For people it does not. */
const NO_THROTTLING = ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];

/** Default profiles live in the job's own temporary directory (TMPDIR), never in the shared .cache/editor folder. */
function makeTempProfile() {
	const base = os.tmpdir();
	fs.mkdirSync(base, { recursive: true });
	return fs.mkdtempSync(path.join(base, 'tmp-profile-'));
}

function reportCleanupError(original, cleanupError) {
	const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
	console.error(`Cleanup failed after error: ${cleanupError instanceof Error ? cleanupError.stack ?? detail : detail}`);
	if (original instanceof Error) {
		original.message = `${original.message}\nCleanup failed: ${detail}`;
		if (original.cause === undefined) original.cause = cleanupError;
	}
}

async function closeAll(...steps) {
	let first;
	for (const step of steps) {
		try {
			await step?.();
		} catch (error) {
			if (!first) first = error;
			else reportCleanupError(first, error);
		}
	}
	if (first) throw first;
}

function browserStillRunning(browser) {
	const proc = browser.process?.();
	if (proc) return proc.exitCode === null && proc.signalCode === null;
	return Boolean(browser.connected);
}

/**
 * Shares an in-flight cleanup promise across concurrent callers, stays idempotent after success,
 * and allows a subsequent retry if an attempt fails.
 */
function makeCloser(fn) {
	let done = false;
	let pending = null;
	return () => {
		if (done) return Promise.resolve();
		if (pending) return pending;
		pending = Promise.resolve().then(fn).then(
			() => { done = true; pending = null; },
			error => { pending = null; throw error; },
		);
		return pending;
	};
}

/** Starts Chrome. With `throttles`, it slows down tabs in the background, as it does for people. */
async function launch({ profile, headless = process.env.HEADED !== '1', args = [], throttles = false, blocksTabs = false }) {
	const ownsProfile = !profile;
	const ownProfile = ownsProfile ? makeTempProfile() : profile;
	let profileRemoved = false;
	const removeProfile = () => {
		if (!ownsProfile || profileRemoved) return;
		fs.rmSync(ownProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
		profileRemoved = true;
	};
	let browser;
	try {
		browser = await puppeteer.launch({
			executablePath: await chromePath(), headless, userDataDir: await prepareProfile(ownProfile), pipe: true, enableExtensions: true, defaultViewport: { width: 1400, height: 900 },
			ignoreDefaultArgs: [...(throttles ? NO_THROTTLING : []), ...(blocksTabs ? ['--disable-popup-blocking'] : [])],
			args: ['--no-first-run', '--no-default-browser-check', '--disable-component-update', '--disable-background-networking', '--window-size=1400,900', ...args],
		});
	} catch (error) {
		try {
			removeProfile();
		} catch (cleanupError) {
			reportCleanupError(error, cleanupError);
		}
		throw error;
	}
	let browserClosed = false;
	const close = makeCloser(async () => {
		let closeError;
		if (!browserClosed) {
			try {
				await browser.close();
				browserClosed = true;
			} catch (error) {
				closeError = error;
			}
		}
		if (closeError && browserStillRunning(browser)) {
			if (ownsProfile && !profileRemoved) {
				reportCleanupError(closeError, new Error(`kept in-use profile ${ownProfile} while browser is still running`));
			}
			throw closeError;
		}
		try {
			removeProfile();
		} catch (cleanupError) {
			if (closeError) reportCleanupError(closeError, cleanupError);
			else throw cleanupError;
		}
		if (closeError) throw closeError;
	});
	return { browser, profile: ownProfile, close };
}

/**
 * Without WebGL, the terminal consists of elements with text, and tests can read it. The live network needs WebGL,
 * so only VS Code itself does not get it. This runs in the page.
 */
function hideGraphicsCard() {
	if (location.pathname.includes('/webview/')) return;
	const { getContext } = HTMLCanvasElement.prototype;
	HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
		return kind.startsWith('webgl') ? null : getContext.call(this, kind, ...options);
	};
}

/** What is about the document of a page, and not about its tab. */
const OF_DOCUMENT = new Set(['$', '$$', '$eval', '$$eval', 'evaluate', 'evaluateHandle', 'waitForSelector', 'waitForFunction', 'click', 'hover', 'focus', 'type']);

/** With a container in its address, a page shows it in a frame: see web/tab.ts. That is what tests want to see. */
function pageWithPlace(page) {
	const place = () => untilStarted(page, 'the place', async () => (await page.$('iframe.place.shown'))?.contentFrame());
	return new Proxy(page, {
		get(_, name) {
			if (OF_DOCUMENT.has(name)) return async (...args) => (await place())[name](...args);
			const value = page[name];
			return typeof value === 'function' ? value.bind(page) : value;
		},
	});
}

/** Opens a tab, and returns what both kinds of editor have in common. `prepare` gets it before it has an address. */
async function openTab({ browser, profile, close, prepare }, address = '') {
	const log = [];       // console messages and errors of the page, its frames and workers
	const requests = [];  // everything that is not packed in the extension
	const newPage = await browser.newPage();
	const page = /[?&](project|environment|container)=/.test(address) ? pageWithPlace(newPage) : newPage;
	await page.evaluateOnNewDocument(hideGraphicsCard);
	await prepare?.(page);
	page.on('console', m => log.push(`${m.type()}: ${m.text()}`));
	page.on('pageerror', e => log.push(`uncaught: ${e?.stack ?? e}`));
	page.on('error', e => log.push(`the page has crashed: ${e.message}`));
	page.on('request', r => { if (/^(https?|wss?):/.test(r.url())) requests.push(r.url()); });
	page.on('requestfailed', r => log.push(`request failed: ${r.url()} ${r.failure()?.errorText}`));
	page.on('dialog', dialog => editor.answer(dialog));

	const editor = {
		browser, page, log, requests, profile, close,
		/** What to do when Chrome asks "Leave site?" */
		answer: dialog => dialog.accept(),
		command: (name, ...args) => page.evaluate((n, a) => globalThis.editor.commands.executeCommand(n, ...a), name, args),
		/** Runs a command whose promise only settles when the user reacts. */
		start: (name, ...args) => page.evaluate((n, a) => { globalThis.editor.commands.executeCommand(n, ...a); }, name, args),
		/** press('Shift', 'F10') */
		async press(...keys) {
			for (const key of keys.slice(0, -1)) await page.keyboard.down(key);
			await page.keyboard.press(keys.at(-1));
			for (const key of keys.slice(0, -1).reverse()) await page.keyboard.up(key);
		},
		// VS Code has other keys for these on a Mac.
		selectAll: () => editor.press(ctrlOrCmd, 'a'),
		save: () => editor.press(ctrlOrCmd, 's'),
		goToEnd: () => isMac ? editor.press('Meta', 'ArrowDown') : editor.press('Control', 'End'),
		/** Clicks a button in a dialog. A Mac shows them in another order. */
		async clickInDialog(name) {
			const button = await until(`the button "${name}"`, async () => {
				for (const b of await page.$$('.monaco-dialog-box .monaco-button')) {
					if ((await b.evaluate(e => e.textContent)).trim() === name) return b;
				}
			});
			await button.click();
		},
		text: selector => page.$$eval(selector, all => all.map(e => e.textContent.replaceAll('\u00a0', ' ')).join('\n')),
		screenshot: file => page.screenshot({ path: file }),
	};
	return editor;
}

/** Waits until the editor is there. If it does not come, the error has the log of the page. */
async function whenReady(editor) {
	try {
		await editor.ready();
		return editor;
	} catch (e) {
		const error = new Error(`${e.message}\n${editor.log.join('\n').slice(0, 3000)}`, { cause: e });
		try {
			await editor.close();
		} catch (cleanupError) {
			reportCleanupError(error, cleanupError);
		}
		throw error;
	}
}

/** `asWebPage` opens the files of the extension from a web server instead. */
export async function openEditor({ extension = testExtensionDir, profile, query = '', headless, asWebPage = false, prepare } = {}) {
	const server = asWebPage && await serve(extension);
	let chrome;
	const closeServer = makeCloser(async () => {
		if (server) await server.close();
	});
	let close;
	let startupClosed = false;
	try {
		chrome = await launch({ profile, headless });
		close = makeCloser(() => {
			startupClosed = true;
			return closeAll(() => chrome.close(), closeServer);
		});
		const editor = await openTab({ ...chrome, close, prepare });
		const { page, browser } = editor;
		const origin = server ? server.origin : `chrome-extension://${(await browser.installExtension(extension)).id}`;
		Object.assign(editor, {
			origin,
			open: (file, options) => page.evaluate((f, o) => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.parse(`memfs:/project/${f}`), o), file, options),
			/** Adds a file to the demo container. */
			write: (file, content) => page.evaluate((f, c) => globalThis.editor.commands.executeCommand('demo-container.write', f, c), file, Buffer.from(content).toString('base64')),
			/** Runs a command that takes the address of a file in the demo container first. */
			commandOn: (name, file, ...args) => page.evaluate((n, f, a) => globalThis.editor.commands.executeCommand(n, globalThis.editor.URI.parse(`memfs:/project/${f}`), ...a), name, file, args),
			/** Waits until the workbench is open and the demo container answers. Files cannot be opened before that. */
			async ready() {
				await untilStarted(page, 'the workbench to open', () => page.$('.monaco-workbench .part.editor'));
				await untilStarted(page, 'the demo container to start', async () => { await editor.command('demo-container.report'); return true; });
			},
			async reload() {
				await page.reload();
				await editor.ready();
			},
			close,
		});
		await page.goto(`${origin}/page.html${query}`);
		return await whenReady(editor);
	} catch (error) {
		if (!startupClosed) {
			try {
				await (close ? close() : closeAll(() => chrome?.close(), closeServer));
			} catch (cleanupError) {
				reportCleanupError(error, cleanupError);
			}
		}
		throw error;
	}
}

/** Images come from the project's own mirror if there is one, so that nobody has to wait for Docker Hub. */
const mirrors = process.env.CAULDRON_MIRROR ? { 'docker.io': `http://${process.env.CAULDRON_MIRROR}` } : undefined;
const serve = (folder, options) => startServer({ folder, port: 0, cache: path.join(workDir, 'tmp-registry'), mirrors, ...options });

/**
 * With the stand-ins, unless `address` says something else. '' is the page as people open it, with the machine.
 * With `blocksTabs`, the browser opens no tab that nobody has clicked for, as it does for people.
 * `server` has more options for its server, for example a cauldron-bridge.
 * @param {{ profile?: string, headless?: boolean, folder?: string, address?: string, args?: string[], throttles?: boolean, blocksTabs?: boolean, server?: import('../../server/serve.ts').ServerOptions, prepare?: (tab: import('puppeteer-core').Page) => unknown }} options
 * @returns {Promise<import('../../tests/story/story.ts').Editor & Record<string, any>>}
 */
export async function openPage({ profile, headless, folder = path.join(distDir, 'web'), address = '?stand-ins', args, throttles, blocksTabs, server: options, prepare } = {}) {
	const chrome = await launch({ profile, headless, args, throttles, blocksTabs });
	let server;
	const closeServer = makeCloser(async () => {
		if (server) await server.close();
	});
	let close;
	let startupClosed = false;
	try {
		server = process.env.AS_EXTENSION ? await asExtension(chrome, address) : await serve(folder, options);
		close = makeCloser(() => {
			startupClosed = true;
			return closeAll(() => chrome.close(), closeServer);
		});
		return await openWindow(server, address, { ...chrome, prepare, close });
	} catch (error) {
		if (!startupClosed) {
			try {
				await (close ? close() : closeAll(() => chrome.close(), closeServer));
			} catch (cleanupError) {
				reportCleanupError(error, cleanupError);
			}
		}
		throw error;
	}
}

/** With AS_EXTENSION=1, the same tests run in the Chrome extension, whose page is the same editor: npm run build in extension/. */
async function asExtension({ browser }, address) {
	if (address.includes('stand-ins')) throw new Error('The Chrome extension has no stand-ins');
	const { id } = await browser.installExtension(path.join(import.meta.dirname, '../../extension/dist/chrome-mv3'));
	return { origin: `chrome-extension://${id}`, page: 'editor.html', async close() {} };
}

async function openWindow(server, address, chrome) {
	const editor = await openTab(chrome, address);
	const { page } = editor;
	const frameOf = async view => {
		let found;
		for (const frame of page.frames()) {
			if (frame.url().includes('sandboxed.html') && await frame.evaluate(() => document.body?.dataset.view).catch(() => undefined) === view) found = frame;
		}
		return found;
	};
	Object.assign(editor, {
		server,
		/** Another tab of the same browser. Without an address, it is the same page again. */
		openWindow: (other = address) => openWindow(server, other, chrome),
		/** Everything in the side bar: containers, images, volumes and networks. */
		trees: () => page.$$eval('.part.sidebar .pane', panes => panes.map(pane => pane.innerText).join('\n')),
		emptyContainers: () => page.$$eval('.part.sidebar .pane-body.welcome [role="button"]', buttons =>
			buttons.some(button => button.checkVisibility() && button.textContent === 'Run Container from Image' &&
				button.closest('.pane')?.querySelector('.pane-header .title')?.textContent === 'Containers')),
		rowInTree: name => until(`${name} in the tree`, async () => {
			for (const r of await page.$$('.part.sidebar .monaco-list-row')) {
				if ((await r.evaluate(e => e.querySelector('.label-name')?.textContent)) === name) return r;
			}
		}),
		async clickInTree(name) {
			await (await editor.rowInTree(name)).click();
		},
		/** Points at a row until its tooltip is there. */
		tooltipInTree: name => until(`the tooltip of ${name}`, async () => {
			// If the tree has drawn the row again, the pointer has to come in again. The page would not notice that it was
			// away if it had been in the frame of a view.
			await page.mouse.move(0, 0);
			await (await (await editor.rowInTree(name)).$('.label-name')).hover();
			return page.waitForSelector('.workbench-hover', { timeout: 4000 });
		}, 30000),
		/** Runs a script in a container that runs, and returns what it prints. The editor does not take part. */
		async exec(container, script) {
			if (!await page.evaluate(() => !!globalThis.testEngine?.exec)) {
				const worker = (await until('the worker between the windows', () => chrome.browser.targets().find(target => target.type() === 'shared_worker'))).url();
				await page.evaluate(await buildEngineClient());
				await page.evaluate((worker, folder) => { globalThis.testEngine = globalThis.testEngine.connect(worker, folder); }, worker, address.includes('stand-ins') ? 'stand-ins' : 'cauldron');
			}
			return page.evaluate((container, script) => globalThis.testEngine.exec(container, script), container, script);
		},
		/** The titles of all tabs. */
		tabs: async () => (await editor.text('.tabs-container .tab .label-name')).split('\n'),
		/** Runs a container that stays, and waits until the tree shows it. The image may have to be pulled first. */
		async run(name, { image = 'alpine:3.20.5', command = 'sleep 1000', options = '', ms } = {}) {
			await editor.command('cauldron.show', { view: 'run', params: { image: `docker run ${options} --name ${name} ${image} ${command}` } });
			// A form for another container can still be there.
			const button = await until('the form', async () => {
				const view = await editor.webview('run');
				return await view.evaluate(name => [...document.querySelectorAll('input')].some(({ value }) => value === name), name) && view.$('::-p-aria([name="Run"][role="button"])');
			});
			await button.click();
			await until(`${name} in the tree`, async () => (await editor.trees()).includes(name), ms);
			// The list takes the place of the form, which somebody can see. Until then, nobody goes on.
			await until('the list instead of the form', async () => !await frameOf('run'));
		},
		/** The frame with the content of a view, as soon as it is there. If there are several, the newest. */
		webview: (view, ms) => until(`the view ${view}`, () => frameOf(view), ms),
		/** Types into the terminal that is visible, or that is about to open. */
		async typeInTerminal(text) {
			// While the panel opens, the terminal moves once more.
			await until('the terminal', async () => {
				await page.click('.terminal-wrapper.active');
				return page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
			});
			await until('the prompt', async () => /[#$] *$/m.test(await editor.terminal()));
			// BusyBox asks the terminal where the cursor is. In the first line, the answer looks like the beginning of
			// a key, and what comes in the next 50 ms gets lost with it, on Linux too.
			await sleep(250);
			await page.keyboard.type(text);
		},
		terminal: () => page.$$eval('.terminal-wrapper.active .xterm-rows > div', rows => rows.map(r => r.textContent.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd()),
		/** Waits until the container tools have started and reached the engine. */
		async ready() {
			await untilStarted(page, 'the editor to start', () => page.evaluate(() => !!globalThis.editor));
			await untilStarted(page, 'the container tools to start', async () => await editor.emptyContainers() || await page.$('.part.sidebar .monaco-list-row, iframe.webview.ready'));
		},
		async reload() {
			await page.reload();
			await editor.ready();
		},
	});
	await page.goto(`${server.origin}/${server.page ?? ''}${address}`);
	return whenReady(editor);
}
