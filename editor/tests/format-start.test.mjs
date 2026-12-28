// The first Format Document, while the default formatter in the project settings is starting.
// Only a command from this test lets the extension finish starting or return its edits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const folder = '/workspaces/shop';
const source = 'const   fruit = "plum";';
const formatted = "const fruit = 'plum'";
const changed = 'Formatter changed. Run Format Document again.';
const makeFormatter = (id, name, behavior) => make(id, { activationEvents: ['onStartupFinished'], extensionKind: ['workspace'] }, `
const v = require('vscode');
exports.activate = async ({ subscriptions }) => {
	const times = { started: Date.now(), calls: [] };
	const gate = Promise.withResolvers();
	const edits = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const status = v.window.createStatusBarItem();
	const command = (key, run) => subscriptions.push(v.commands.registerCommand('${name}.' + key, run));
	command('release', gate.resolve);
	command('finish', finish.resolve);
	command('times', () => times);
	command('text', () => v.window.activeTextEditor.document.getText());
	command('switch', () => v.workspace.getConfiguration('editor').update('defaultFormatter', 'vscode.typescript-language-features', v.ConfigurationTarget.Workspace));
	status.text = '${name} starting';
	status.show();
	await gate.promise;
	if ('${behavior}' === 'fails') throw new Error('The formatter did not start');
	const files = '${behavior}' === 'unsupported' ? 'plaintext' : 'javascript';
	const format = async (doc, token, kind) => {
		times.calls.push({ at: Date.now(), kind });
		token.onCancellationRequested(() => { times.cancelled = Date.now(); });
		status.text = '${name} formatting';
		const edit = v.TextEdit.replace(doc.lineAt(0).range, "${formatted}");
		if (['replace', 'additional', 'working'].includes('${behavior}')) await edits.promise;
		times.returned = Date.now();
		status.text = '${name} returning';
		return [edit];
	};
	const provider = {
		provideDocumentFormattingEdits: (doc, options, token) => format(doc, token, 'document'),
		provideDocumentRangeFormattingEdits: (doc, range, options, token) => format(doc, token, 'range'),
	};
	const whole = () => v.languages.registerDocumentFormattingEditProvider(files, provider);
	const registration = ['range', 'additional'].includes('${behavior}')
		? v.languages.registerDocumentRangeFormattingEditProvider(files, provider)
		: whole();
	command('whole', () => {
		if ('${behavior}' !== 'additional') {
			times.removed = Date.now();
			registration.dispose();
		}
		times.whole = Date.now();
		subscriptions.push(v.languages.registerDocumentFormattingEditProvider(files, {
			provideDocumentFormattingEdits: (doc, options, token) => format(doc, token, 'new document'),
		}));
		status.text = '${name} whole registered';
	});
	command('complete', edits.resolve);
	subscriptions.push(registration, status);
	status.text = '${name} registered';
	times.registered = Date.now();
	if (['early', 'additional'].includes('${behavior}')) await finish.promise;
	times.finished = Date.now();
};
`);

async function install(store, shop, pack) {
	// The store handles the publisher prompt. Keep the actual completion of the install command.
	const installed = Promise.withResolvers();
	await store.install({ ...shop, start(id, ...args) {
		installed.resolve(shop.page.evaluate(async (id, args) => {
			const began = Date.now();
			await globalThis.editor.commands.executeCommand(id, ...args);
			return { began, installed: Date.now() };
		}, id, args));
	} }, pack);
	return installed.promise;
}

let count = 0;
async function project(t, behavior = 'normal', afterRegistration = false) {
	const id = 'orchard-' + ++count;
	const pack = makeFormatter(id, 'orchard', behavior);
	const other = behavior === 'unrelated' && makeFormatter('other', 'other', 'normal');
	const store = await desktopExtensions(other ? [other, pack] : [pack]);
	t.after(() => store.close());
	const home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	t.after(() => home.close());
	const shop = await openProject(home, {
		'.cauldron': 'dev:\n  image: node:24-slim\n  setup: []\n',
		'.vscode/settings.json': JSON.stringify({ 'editor.defaultFormatter': 'by-' + id + '.' + id }),
		'app.js': source + '\n',
		'second.js': 'const second = 2;\n',
	});
	t.diagnostic('Project opened in ' + await home.browser.version());
	const { open } = hands(() => shop, folder);
	await open('app.js');
	const code = () => shop.text('.editor-group-container.active .view-line').then(s => s.replaceAll('\u00a0', ' ').trim());
	const status = () => shop.text('.statusbar');
	const dialog = () => shop.text('.monaco-dialog-box .dialog-message-container');
	const notices = () => shop.page.evaluate(message => [...document.querySelectorAll('.notifications-toasts .notification-list-item-message')]
		.filter(item => item.checkVisibility() && item.innerText === message).length, changed);
	const waitFor = label => until(label, async () => (await status()).includes(label), 30_000);
	const capture = async suffix => {
		if (process.env.FORMAT_PICTURES) await shop.screenshot(process.env.FORMAT_PICTURES + '/' + behavior + '-' + suffix + '.png');
	};
	if (other) {
		await install(store, shop, other);
		await waitFor('other starting');
	}
	await shop.command('workbench.action.focusActiveEditorGroup');
	const times = await install(store, shop, pack);
	const release = () => shop.command('orchard.release');
	if (afterRegistration) {
		await waitFor('orchard starting');
		await release();
		await waitFor('orchard registered');
	}
	let ended = false;
	const done = shop.page.evaluate(async () => {
		const sent = Date.now();
		await globalThis.editor.commands.executeCommand('editor.action.formatDocument');
		return { sent, ended: Date.now() };
	}).then(request => {
		ended = true;
		t.diagnostic('Action ' + JSON.stringify({ ...times, ...request }));
	});
	if (!afterRegistration) {
		await until('formatter starting or the refusal', async () => (await dialog()) || (await status()).includes('orchard starting'), 30_000);
	}
	await capture('first');
	const refusal = await dialog();
	t.diagnostic(refusal || 'Formatter still starting, no refusal');
	if (refusal) {
		await shop.page.keyboard.press('Escape');
		await done;
		if (!afterRegistration && behavior === 'normal') {
			await waitFor('orchard starting');
			await release();
			await waitFor('orchard registered');
			t.diagnostic('Provider after refusal ' + JSON.stringify(await shop.command('orchard.times')));
		}
		assert.fail('Format Document rejected the default formatter during startup. ' + refusal);
	}
	if (!afterRegistration) {
		assert.equal(await code(), source);
		assert.equal(ended, false, 'the request should still be pending');
	}
	return { shop, open, code, status, dialog, notices, waitFor, done, release, capture, extension: 'by-' + id + '.' + id, ended: () => ended };
}

test('the first Format Document uses the selected formatter when it starts', async t => {
	const { shop, code, done, release, capture } = await project(t);
	const sidebar = () => shop.page.evaluate(() => !!document.querySelector('.part.sidebar')?.checkVisibility());
	const initial = await sidebar();
	await shop.command('workbench.action.toggleSidebarVisibility');
	await until('unrelated sidebar command while waiting', async () => await sidebar() !== initial);
	await release();
	await done;
	await until('first edit', async () => await code() === formatted);
	const times = await shop.command('orchard.times');
	t.diagnostic('Provider ' + JSON.stringify(times));
	assert.equal(times.calls.length, 1);
	await capture('edit');
});

for (const after of [false, true]) {
	test('registration while still activating, request ' + (after ? 'after registration' : 'before registration'), async t => {
		const { shop, code, done, release, capture } = await project(t, 'early', after);
		if (!after) await release();
		try {
			await until('edit before activation ends', async () => await code() === formatted);
			await done;
			const times = await shop.command('orchard.times');
			assert.equal(times.finished, undefined);
			assert.equal(times.calls.length, 1);
		} finally {
			t.diagnostic('While held ' + JSON.stringify(await shop.command('orchard.times')));
			await capture(after ? 'later' : 'immediate');
			await shop.command('orchard.finish');
			await done;
			t.diagnostic('After release ' + JSON.stringify(await shop.command('orchard.times')));
		}
	});
}

test('another extension still starting does not delay the selected formatter', async t => {
	const { shop, code, status, done, release } = await project(t, 'unrelated');
	await release();
	await done;
	await until('selected edit', async () => await code() === formatted);
	assert.match(await status(), /other starting/);
	await shop.command('other.release');
});

for (const [name, change, expected] of [
	['Escape', ({ shop }) => shop.page.keyboard.press('Escape'), source],
	['typing', ({ shop }) => shop.command('type', { text: 'x' }), 'x' + source],
	['moving the selection', ({ shop }) => shop.command('cursorRightSelect'), source],
	['switching documents', ({ open }) => open('second.js'), 'const second = 2;'],
	['changing the default', ({ shop }) => shop.command('orchard.switch'), source],
]) {
	test(name + ' cancels the request before registration', async t => {
		const check = await project(t);
		await change(check);
		await until('cancelled before registration', check.ended);
		await check.done;
		await check.release();
		await check.waitFor('orchard registered');
		await until('editor text after cancellation', async () => await check.code() === expected);
		assert.deepEqual((await check.shop.command('orchard.times')).calls, []);
		assert.equal(await check.dialog(), '');
		assert.equal(await check.notices(), 0);
		if (name === 'switching documents') {
			await check.open('app.js');
			assert.equal(await check.code(), source);
		}
	});
}

for (const [name, behavior, expected, kind] of [
	['adding a whole-file provider leaves the original range registration active', 'additional', formatted, 'range'],
	['replacing the provider under the same extension discards the old edit', 'replace', source, 'document'],
]) {
	test(name, async t => {
		const { shop, code, waitFor, done, release, capture, notices } = await project(t, behavior);
		await release();
		await waitFor('orchard formatting');
		await shop.command('orchard.whole');
		await waitFor('orchard whole registered');
		t.diagnostic('Before returning the edit ' + JSON.stringify(await shop.command('orchard.times')));
		await shop.command('orchard.complete');
		await waitFor('orchard returning');
		await done;
		await shop.command('orchard.finish');
		const times = await shop.command('orchard.times');
		t.diagnostic('After returning the edit ' + JSON.stringify(times));
		await capture('decision');
		assert.deepEqual(times.calls.map(call => call.kind), [kind]);
		assert.equal(await shop.command('orchard.text'), expected + '\n');
		await until('document after the provider returns', async () => await code() === expected);
		if (behavior === 'replace') {
			assert.ok(times.cancelled);
			assert.equal(await notices(), 1, 'explain the cancelled format once');
			// A separate user request after replacement, on the unchanged file.
			await shop.command('editor.action.formatDocument');
			await until('new formatter edit', async () => await code() === formatted);
			const after = await shop.command('orchard.times');
			t.diagnostic('Fresh request ' + JSON.stringify(after));
			assert.deepEqual(after.calls.map(call => call.kind), [kind, 'new document']);
			await capture('fresh');
		} else {
			assert.equal(await notices(), 0);
		}
	});
}

for (const [name, change, expected] of [
	['typing', ({ shop }) => shop.command('type', { text: 'x' }), 'x' + source],
	['choosing another default', ({ shop }) => shop.command('orchard.switch'), source],
	['changing the selection', ({ shop }) => shop.command('cursorRightSelect'), source],
	['pressing Escape', ({ shop }) => shop.page.keyboard.press('Escape'), source],
]) {
	test('while formatting, ' + name + ' discards the late result', async t => {
		const check = await project(t, 'working');
		const { shop, code, waitFor, done, release, notices } = check;
		await release();
		await waitFor('orchard formatting');
		await change(check);
		await until('the user cancelled the format', async () => (await shop.command('orchard.times')).cancelled);
		await shop.command('orchard.whole');
		await waitFor('orchard whole registered');
		await shop.command('orchard.complete');
		await waitFor('orchard returning');
		await done;
		const times = await shop.command('orchard.times');
		t.diagnostic('After returning the edit ' + JSON.stringify(times));
		assert.equal(times.calls.length, 1);
		assert.ok(times.cancelled <= times.removed);
		assert.equal(await shop.command('orchard.text'), expected + '\n');
		await until('editor text after the late result', async () => await code() === expected);
		assert.equal(await notices(), 0);
	});
}

test('uninstalling the starting extension cancels the request quietly', async t => {
	const check = await project(t);
	await check.shop.command('workbench.extensions.uninstallExtension', check.extension);
	await until('uninstall ends the request', check.ended);
	await check.done;
	assert.equal(await check.code(), source);
	assert.equal(await check.notices(), 0);
});

test('a range formatter can serve the first whole file request', async t => {
	const { shop, code, done, release } = await project(t, 'range');
	await release();
	await done;
	await until('range formatter edit', async () => await code() === formatted);
	assert.equal((await shop.command('orchard.times')).calls.length, 1);
});

test('startup failure is reported and the request ends', async t => {
	const { shop, code, dialog, done, release, capture } = await project(t, 'fails');
	await release();
	await until('activation error', async () => (await shop.text('.notifications-toasts')).includes('The formatter did not start'));
	await capture('error');
	assert.equal(await dialog(), '');
	await done;
	assert.equal(await code(), source);
});

test('a formatter for another language still gets the normal explanation', async t => {
	const { shop, code, dialog, done, release, capture } = await project(t, 'unsupported');
	await release();
	await until('unsupported language', async () => (await dialog()).includes("cannot format 'JavaScript'"));
	await capture('refusal');
	await shop.page.keyboard.press('Escape');
	await done;
	assert.equal(await code(), source);
});
