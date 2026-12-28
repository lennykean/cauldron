// Signing in, unlocking and adding variables in PageDialog keep taking immediate keys and clicks,
// because only needs-form refreshes from the engine set `fromOutside`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { build } from 'vite';
import { chromePath } from '../scripts/paths.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const sleep = ms => new Promise(done => setTimeout(done, ms));

let out, server, browser;

before(async () => {
	out = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-dialog-replies-'));
	const at = path.join(root, 'extension/logins/src');
	const entry = path.join(out, 'entry.ts');
	fs.writeFileSync(entry, `
import { PageDialog } from '${at}/page-dialog.ts';
import { LastInput } from '${at}/last-input.ts';
import { signIn } from '${at}/sign-in.ts';
import { openLock } from '${at}/lock.ts';
import { manage } from '${at}/manage.ts';
const last = new LastInput(new AbortController().signal);
const run = (place: 'middle' | 'top' | 'corner', work: (dialog: PageDialog) => Promise<unknown>) => {
	const dialog = new PageDialog(place, last);
	return work(dialog).finally(() => dialog.close());
};
Object.assign(globalThis, { signIn, openLock, manage, runDialog: run });
`);
	await build({
		configFile: false,
		logLevel: 'error',
		root,
		resolve: { alias: { '@cauldron/api-client': path.join(root, 'extension/api-client/src/index.ts') } },
		build: { outDir: path.join(out, 'dist'), emptyOutDir: true, minify: false, target: 'esnext', cssCodeSplit: false, lib: { entry, formats: ['es'], fileName: () => 'main.js', cssFileName: 'main' } },
	});
	server = http.createServer((request, response) => {
		if (request.url === '/main.js') {
			return response.writeHead(200, { 'content-type': 'text/javascript' }).end(fs.readFileSync(path.join(out, 'dist/main.js')));
		}
		response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body class="monaco-workbench"><textarea id="editor"></textarea><script type="module" src="/main.js"></script>');
	}).listen(0, '127.0.0.1');
	await new Promise(done => server.once('listening', done));
	browser = await puppeteer.launch({ executablePath: await chromePath(), headless: true, args: ['--no-sandbox'] });
});

after(async () => {
	await browser?.close();
	server?.close();
	if (out) fs.rmSync(out, { recursive: true, force: true });
});

async function withPage(run) {
	const page = await browser.newPage();
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	try {
		await page.goto(`http://127.0.0.1:${server.address().port}/`);
		await page.waitForFunction(() => globalThis.runDialog);
		await page.evaluate(() => { globalThis.given = []; });
		await run(page);
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
}

const state = page => page.evaluate(() => {
	const dialog = document.querySelector('.cauldron-dialog');
	const one = document.activeElement;
	return {
		title: dialog?.querySelector('h2')?.innerText ?? null,
		problem: dialog?.querySelector('.problem')?.innerText ?? null,
		fields: [...(dialog?.querySelectorAll('.field input, .field select') ?? [])].map(it => it.value),
		keyboard: `${one.tagName} ${(one.closest('.field') ?? one).textContent.slice(0, 40)}`,
		given: globalThis.given,
	};
});

test('GitHub code expires, then a token typed at once signs in', { timeout: 30_000 }, () => withPage(async page => {
	await page.evaluate(() => {
		const token = Promise.withResolvers();
		globalThis.fail = () => token.reject(new Error('The code has expired'));
		void runDialog('middle', dialog => signIn(dialog, {
			site: { name: 'GitHub', isGitHub: true, tokenPage: 'https://github.test/', tokenSteps: 'Steps.', anyAccount: 'x' },
			repository: 'a/b',
			asker: { command: 'git push', container: 'c', project: { id: 'p', name: 'shop' } },
			use: async ({ secret }) => { globalThis.given.push(secret); },
			startCodeLogin: () => ({ code: Promise.resolve('ABCD-1234'), token: token.promise, page: 'https://github.test/', stop() {} }),
		}));
	});
	await sleep(700);
	await page.evaluate(() => globalThis.fail());
	await page.waitForFunction(() => document.querySelector('.cauldron-dialog input'));
	await page.keyboard.type('ghp_token');
	assert.deepEqual((await state(page)).fields, ['ghp_token']);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
	assert.deepEqual((await state(page)).given, ['ghp_token']);
}));

test('wrong token, then the right one typed at once signs in', { timeout: 30_000 }, () => withPage(async page => {
	await page.evaluate(() => void runDialog('middle', dialog => signIn(dialog, {
		site: { name: 'GitLab', isGitHub: false, tokenPage: 'https://gitlab.test/', tokenSteps: 'Steps.', anyAccount: 'x' },
		repository: 'a/b',
		asker: { command: 'git push', container: 'c', project: { id: 'p', name: 'shop' } },
		use: async ({ secret }) => { globalThis.given.push(secret); return secret === 'right' ? undefined : 'GitLab does not accept this token.'; },
	})));
	await sleep(700);
	await page.keyboard.type('wrong');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => /not accept/.test(document.querySelector('.cauldron-dialog')?.innerText ?? ''));
	await page.keyboard.type('right');
	assert.deepEqual((await state(page)).fields, ['right']);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
	assert.deepEqual((await state(page)).given, ['wrong', 'right']);
}));

test('after clicking Open gitlab.test, a token typed at once goes into the field', { timeout: 30_000 }, () => withPage(async page => {
	await page.evaluate(() => {
		window.open = () => null;
		void runDialog('middle', dialog => signIn(dialog, {
			site: { name: 'GitLab', isGitHub: false, tokenPage: 'https://gitlab.test/', tokenSteps: 'Steps.', anyAccount: 'x' },
			repository: 'a/b',
			asker: { command: 'git push', container: 'c', project: { id: 'p', name: 'shop' } },
			use: async ({ secret }) => { globalThis.given.push(secret); },
		}));
	});
	await sleep(700);
	await page.evaluate(() => [...document.querySelectorAll('.cauldron-dialog button')].find(it => /Open /.test(it.textContent)).click());
	await sleep(50);
	await page.keyboard.type('glpat_token');
	assert.deepEqual((await state(page)).fields, ['glpat_token']);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
	assert.deepEqual((await state(page)).given, ['glpat_token']);
}));

test('name and wrong password, then right password typed at once signs in', { timeout: 30_000 }, () => withPage(async page => {
	await page.evaluate(() => void runDialog('middle', dialog => signIn(dialog, {
		site: { name: 'git.test', isGitHub: false },
		repository: 'a/b',
		asker: { command: 'git push', container: 'c', project: { id: 'p', name: 'shop' } },
		use: async ({ account, secret }) => { globalThis.given.push(`${account}:${secret}`); return secret === 'right' ? undefined : 'No.'; },
	})));
	await sleep(700);
	await page.keyboard.type('ada');
	await page.keyboard.press('Tab');
	await page.keyboard.type('wrong');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => document.querySelector('.cauldron-dialog .problem'));
	await page.keyboard.type('right');
	assert.deepEqual((await state(page)).fields, ['ada', 'right']);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
	assert.deepEqual((await state(page)).given, ['ada:wrong', 'ada:right']);
}));

test('wrong lock password, then right password typed at once unlocks', { timeout: 30_000 }, () => withPage(async page => {
	await page.evaluate(() => {
		let tries = 0;
		void runDialog('middle', dialog => openLock(
			dialog,
			{ kind: 'password', salt: btoa('0123456789abcdef'), rounds: 1000, check: '' },
			{ logins: { unlock: async () => { globalThis.given.push(`try ${++tries}`); if (tries === 1) throw new Error('This is not it'); } }, cookie: { keep() {}, forget() {} } },
			new AbortController().signal,
		).then(it => globalThis.given.push(`open ${it}`), error => globalThis.given.push(`error ${error.message}`)));
	});
	await sleep(700);
	await page.keyboard.type('wrong');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => document.querySelector('.cauldron-dialog .problem'));
	await page.keyboard.type('right');
	assert.deepEqual((await state(page)).fields, ['right']);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
	assert.deepEqual((await state(page)).given, ['try 1', 'try 2', 'open true']);
}));

test('whole .env pasted into Add a variable accepts Return or click after 100 ms', { timeout: 30_000 }, async () => {
	for (const how of ['enter', 'click']) {
		await withPage(async page => {
			await page.evaluate(() => void runDialog('middle', dialog => manage(dialog, { task: 'add', kind: 'variable' }, {
				logins: { list: async () => ({ logins: [] }), addVariables: async text => { globalThis.given.push(text.replaceAll('\n', ' ')); } },
				files: {},
			})));
			await sleep(700);
			await page.evaluate(() => {
				const clipboardData = new DataTransfer();
				clipboardData.setData('text', 'ONE=1\nTWO=2\n');
				document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
			});
			await page.waitForFunction(() => /Add 2 variables/.test(document.querySelector('.cauldron-dialog h2')?.innerText ?? ''));
			await sleep(100);
			if (how === 'enter') await page.keyboard.press('Enter');
			else await page.evaluate(() => [...document.querySelectorAll('.cauldron-dialog button')].find(it => /Add 2/.test(it.textContent)).click());
			await page.waitForFunction(() => !document.querySelector('.cauldron-dialog'));
			assert.deepEqual((await state(page)).given, ['ONE=1 TWO=2 ']);
		});
	}
});
