// Custom editor pre-save Timeline safety: no lost newer work on restore, non-blocking saves, deduplication, and per-file budgets.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const pics = make('pics', { displayName: 'Pics', contributes: {
	customEditors: [
		{ viewType: 'pics.canvas', displayName: 'Pics', selector: [{ filenamePattern: '*.pic' }] },
		{ viewType: 'pics.text', displayName: 'Words', selector: [{ filenamePattern: '*.words' }] },
	],
	commands: ['mode', 'dirty', 'edit', 'replace', 'saves', 'backup', 'resume'].map(name => ({ command: 'pics.' + name, title: name })),
} }, `
const { commands, EventEmitter, Range, Uri, window, workspace, WorkspaceEdit } = require('vscode');
const changed = new EventEmitter();
const open = new Map();
const backup = {};
let mode = { bytes: 0 }, saves = [], words, resume;
exports.activate = ({ subscriptions }) => {
	const add = (name, run) => subscriptions.push(commands.registerCommand('pics.' + name, run));
	add('mode', next => { mode = next; });
	add('backup', () => ({ ...backup, waiting: !!resume }));
	add('resume', () => { resume(); resume = undefined; });
	add('saves', () => { const all = saves; saves = []; return all; });
	add('dirty', name => { const doc = [...open.values()].find(({ uri }) => uri.path.endsWith('/' + name)); if (!doc) return false; changed.fire({ document: doc, undo() {}, redo() {} }); return true; });
	add('edit', async () => { const edit = new WorkspaceEdit(); edit.insert(words.uri, words.positionAt(words.getText().length), '+'); await workspace.applyEdit(edit); });
	add('replace', async (name, text) => {
		const doc = [...open.values()].find(({ uri }) => uri.path.endsWith('/' + name));
		if (doc) {
			doc.draft = text;
			changed.fire({ document: doc, undo() {}, redo() {} });
			return true;
		}
		if (!words?.uri.path.endsWith('/' + name)) return false;
		const edit = new WorkspaceEdit();
		edit.replace(words.uri, new Range(words.positionAt(0), words.positionAt(words.getText().length)), text);
		return workspace.applyEdit(edit);
	});
	subscriptions.push(window.registerCustomEditorProvider('pics.canvas', {
		onDidChangeCustomDocument: changed.event,
		async openCustomDocument(uri, { backupId }) {
			const doc = { uri, dispose() { open.delete(String(uri)); } };
			if (backupId && backupId !== String(uri)) {
				doc.draft = Buffer.from(await workspace.fs.readFile(Uri.parse(backupId))).toString();
				backup.recovered = backupId;
			}
			open.set(String(uri), doc);
			return doc;
		},
		resolveCustomEditor(doc, { webview }) { webview.html = '<p id="pic">' + doc.uri.path.split('/').pop() + '</p>'; },
		saveCustomDocument: async doc => {
			saves.push(Date.now());
			const text = doc.draft ?? mode.text;
			await workspace.fs.writeFile(doc.uri, text !== undefined ? Buffer.from(text) : Buffer.alloc(mode.bytes, mode.letter ?? 'x'));
		},
		saveCustomDocumentAs: (doc, uri) => workspace.fs.writeFile(uri, Buffer.from(doc.draft)),
		revertCustomDocument(doc) {
			if (mode.hang) return new Promise(() => {});
			delete doc.draft;
			if (mode.holdRevert) return new Promise(resolve => { resume = resolve; });
			if (mode.editOnRevert) {
				doc.draft = mode.editOnRevert;
				changed.fire({ document: doc, undo() {}, redo() {} });
			}
		},
		async backupCustomDocument(doc, { destination }) {
			if (!mode.holdRevert || !doc.draft) return { id: String(doc.uri), delete() {} };
			await workspace.fs.writeFile(destination, Buffer.from(doc.draft));
			const id = backup.saved = String(destination);
			return { id, delete() { backup.deleted = id; return workspace.fs.delete(destination); } };
		},
	}));
	subscriptions.push(window.registerCustomEditorProvider('pics.text', {
		resolveCustomTextEditor(document, { webview }) { words = document; webview.html = '<p id="words">' + document.uri.path.split('/').pop() + '</p>'; },
	}));
};
`);

let home, shop, store;
before(async () => {
	store = await desktopExtensions([pics]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, {
		'stale.pic': 'first',
		'line.pic': 'first',
		'hang.pic': 'first',
		'full.pic': 'first',
		'slow.pic': 'first',
		'budget.pic': 'first',
		'grow.pic': 'first',
		'large.pic': 'first',
		'huge.pic': 'first',
		'quota.pic': 'first',
		'quota2.pic': 'first',
		'timeline-full.pic': 'first',
		'oldest.pic': 'first',
		'pruned.pic': 'first',
		'note.words': 'first',
		'draft.pic': 'first',
		'draft.words': 'first',
		'source.pic': 'source',
		'target.pic': 'first',
		'pending.pic': 'first',
		'backup.pic': 'first',
	});
	const installation = shop.command('workbench.extensions.installExtension', 'by-pics.pics');
	await shop.clickInDialog('Trust Publisher & Install');
	await installation;
});
after(async () => {
	await home?.close();
	store?.close();
});

const read = name => home.exec('shop-dev', `head -c 40 /workspaces/shop/${name}`);
const open = name => shop.page.evaluate(name => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(`/workspaces/shop/${name}`), { preview: false }), name);
const settled = () => sleep(1200);
/** The Timeline merges saves within ten seconds, so the file gets an older mtime in between. */
const older = (name, round) => home.exec('shop-dev', `touch -d "2026-01-01 00:${String(round).padStart(2, '0')}:00" /workspaces/shop/${name}`);
/** Simulate full IndexedDB storage for Timeline writes. */
const fillHistory = () => shop.page.evaluate(() => {
	const { put } = IDBObjectStore.prototype;
	globalThis.putAgain = () => { IDBObjectStore.prototype.put = put; };
	IDBObjectStore.prototype.put = function (value, key) {
		if (String(key).includes('/History/')) throw new DOMException('full', 'QuotaExceededError');
		return put.call(this, value, key);
	};
});
const unfillHistory = () => shop.page.evaluate(() => globalThis.putAgain?.());

/** Everything that the Timeline has saved: the beginning of each copy, by file. */
const copies = name => shop.page.evaluate(async name => {
	const answer = request => new Promise((done, failed) => { request.onsuccess = () => done(request.result); request.onerror = () => failed(request.error); });
	const db = await answer(indexedDB.open('vscode-web-db'));
	const files = () => db.transaction('vscode-userdata-store').objectStore('vscode-userdata-store');
	const text = value => typeof value === 'string' ? value : new TextDecoder().decode(value.subarray(0, 100_000));
	const keys = (await answer(files().getAllKeys())).map(String).filter(key => key.includes('/History/'));
	let found;
	for (const key of keys.filter(key => key.endsWith('/entries.json'))) {
		const listing = JSON.parse(text(await answer(files().get(key))));
		if (listing.resource.endsWith('/' + name)) found = { folder: key.replace('/entries.json', ''), entries: listing.entries };
	}
	const result = [];
	for (const { id, source, timestamp } of found?.entries ?? []) {
		const value = await answer(files().get(`${found.folder}/${id}`));
		result.push({ id, source: source ?? 'saved', timestamp, size: value?.length, text: value && text(value).slice(0, 20) });
	}
	db.close();
	return result;
}, name);

async function draw(name, mode) {
	await open(name);
	await until(`${name} to be there`, () => shop.command('pics.dirty', name).catch(() => false), 20_000);
	await shop.command('pics.mode', mode);
	await shop.command('pics.saves');
	const start = Date.now();
	await shop.command('workbench.action.files.save');
	const whole = Date.now() - start;
	const [began] = await shop.command('pics.saves');
	return { waited: began - start, whole };
}

const toast = async (name, label) => until(`${label} for ${name}`, async () => {
	for (const item of await shop.page.$$('.notifications-toasts .notification-list-item')) {
		if (!(await item.evaluate(e => e.textContent)).includes(name)) continue;
		for (const one of await item.$$('.monaco-button')) if ((await one.evaluate(e => e.textContent?.trim())) === label) return one;
	}
}, 10_000);

async function triggerTimelineRestore() {
	await shop.start('timeline.focus');
	const row = await until('an entry', async () => {
		for (const one of await shop.page.$$('.timeline-tree-view .monaco-list-row')) if (/Before Save/.test(await one.evaluate(e => e.textContent ?? ''))) return one;
	});
	await row.click({ button: 'right' });
	const item = await until('Restore Contents', async () => {
		for (const one of await shop.page.$$('.monaco-menu .action-label')) if ((await one.evaluate(e => e.textContent?.trim())) === 'Restore Contents') return one;
	});
	await sleep(300);
	await item.click();
}

test('1 stale Restore button asks when the file is no longer empty and keeps the newer work in the Timeline', async () => {
	await draw('stale.pic', { bytes: 0 });
	const button = await toast('stale.pic', 'Restore');
	await sleep(400);
	await draw('stale.pic', { text: 'three hours of work' });
	assert.equal(await read('stale.pic'), 'three hours of work');
	await button.click();
	await until('confirmation dialog for non-empty file', async () => (await shop.text('.monaco-dialog-box')).includes('This replaces what is in the file now.'), 10_000);
	// Confirming Restore must save "three hours of work" into Timeline before restoring "first".
	await shop.clickInDialog('Restore');
	await until('stale.pic restored to first', async () => await read('stale.pic') === 'first', 10_000);
	await settled();
	const all = await copies('stale.pic');
	assert.ok(all.some(({ text }) => text === 'three hours of work'), `missing newer work in Timeline: ${JSON.stringify(all)}`);
});

test('2 Restore Contents in the Timeline keeps what was saved last', async () => {
	await draw('line.pic', { text: 'second' });
	await settled();
	await draw('line.pic', { text: 'the last good one' });
	await settled();
	await triggerTimelineRestore();
	await shop.clickInDialog('Restore');
	await until('the older content', async () => await read('line.pic') !== 'the last good one');
	await settled();
	const all = await copies('line.pic');
	assert.ok(all.some(({ text }) => text === 'the last good one'), `missing last saved content in Timeline: ${JSON.stringify(all)}`);
});

test('3 a custom text editor takes one place in the Timeline for each save', async () => {
	await open('note.words');
	await until('the words', () => shop.command('pics.edit').then(() => true, () => false), 20_000);
	for (let round = 0; round < 6; round++) {
		await shop.command('pics.edit');
		await shop.command('workbench.action.files.save');
		await sleep(700);
	}
	const all = await copies('note.words');
	assert.ok(all.length <= 7, `${all.length} entries for 6 saves: ${JSON.stringify(all)}`);
});

test('4 a dirty tab closes on Don\'t Save even if the extension never answers $revert', async () => {
	await open('hang.pic');
	await until('hang.pic', () => shop.command('pics.dirty', 'hang.pic').catch(() => false), 20_000);
	await shop.command('pics.mode', { text: 'x', hang: true });
	await shop.start('workbench.action.closeActiveEditor');
	await shop.clickInDialog("Don't Save");
	await until('hang.pic tab closed', async () => !(await shop.text('.tabs-container .tab .label-name')).includes('hang.pic'), 4_000);
	await shop.command('pics.mode', { text: 'x' });
});

test('5 full quota on Timeline storage does not block saving', async () => {
	await fillHistory();
	const time = await draw('full.pic', { text: 'saved' });
	await unfillHistory();
	assert.equal(await read('full.pic'), 'saved');
	assert.ok(time.whole < 3000, `full quota save took ${time.whole} ms`);
});

test('6 busy browser storage does not hold up a save and leaves no late copy of new content', async () => {
	await draw('slow.pic', { text: 'one' });
	await sleep(1000);
	await shop.page.evaluate(() => new Promise(started => {
		const opening = indexedDB.open('vscode-web-db');
		opening.onsuccess = () => {
			const db = opening.result, end = Date.now() + 10_000;
			const files = db.transaction('vscode-userdata-store', 'readwrite').objectStore('vscode-userdata-store');
			const hold = () => { started(); if (Date.now() < end) files.get('/none').onsuccess = hold; else db.close(); };
			files.get('/none').onsuccess = hold;
		};
	}));
	const time = await draw('slow.pic', { text: 'two' });
	assert.ok(time.waited < 2500, `the save began after ${time.waited} ms`);
	assert.equal(await read('slow.pic'), 'two');
	// Wait for the 10 s storage lock to clear and ensure no late copy wrote "two" under Before Save.
	await sleep(10_500);
	const all = await copies('slow.pic');
	assert.ok(!all.some(({ text }) => text === 'two'), `late copy saved new content under old entry: ${JSON.stringify(all)}`);
});

test('7 per-file 40 MB budget prunes oldest copies while keeping the newest (10 entries)', async () => {
	const bytes = 3.9e6;
	await draw('budget.pic', { bytes, letter: 'a' });
	for (let round = 1; round <= 14; round++) {
		await older('budget.pic', round);
		await draw('budget.pic', { bytes, letter: String.fromCharCode(97 + round) });
	}
	const all = await copies('budget.pic');
	const totalBytes = all.reduce((sum, { size }) => sum + (size ?? 0), 0);
	console.log(`BUDGET_RESULT: entries=${all.length} totalMB=${(totalBytes / 1e6).toFixed(2)} latest=${all.at(-1)?.text?.slice(0, 4)}`);
	assert.ok(totalBytes <= 40 * 1024 * 1024, `expected <= 40 MB, got ${(totalBytes / 1e6).toFixed(2)} MB (${all.length} entries)`);
	assert.equal(all.length, 10, `expected 10 entries in 40 MB budget, got ${all.length}`);
	assert.ok(all.at(-1)?.text?.startsWith('nnnn'), `expected newest entry kept: ${JSON.stringify(all.at(-1))}`);
});

test('8 a picture that grows across 4 MB keeps its older copies within the 40 MB budget', async () => {
	await draw('grow.pic', { bytes: 3.9e6 });
	for (let round = 0; round < 8; round++) {
		await older('grow.pic', round);
		await draw('grow.pic', { bytes: 3.9e6, letter: String.fromCharCode(97 + round) });
	}
	await settled();
	const before = await copies('grow.pic');
	await older('grow.pic', 20);
	await draw('grow.pic', { bytes: 4.3e6, letter: 'y' });
	await older('grow.pic', 21);
	await draw('grow.pic', { bytes: 4.3e6, letter: 'z' });
	await settled();
	const after = await copies('grow.pic');
	const totalBytes = after.reduce((sum, { size }) => sum + (size ?? 0), 0);
	console.log(`GROW_RESULT: before=${before.length} after=${after.length} totalMB=${(totalBytes / 1e6).toFixed(2)}`);
	assert.ok(totalBytes <= 40 * 1024 * 1024, `expected <= 40 MB, got ${(totalBytes / 1e6).toFixed(2)} MB`);
	assert.ok(after.length > 2, `${before.length} copies before, ${after.length} after`);
	assert.ok(after.at(-1)?.text?.startsWith('yyyy'), `expected newest pre-save copy kept: ${JSON.stringify(after.at(-1))}`);
});

test('9 large files follow the 40 MB budget (6 MB keeps multiple, 64 MB keeps newest) and measure 64 MB save cost', async () => {
	// 6 MB file saved 3 times keeps all 3 pre-save copies (<= 40 MB budget).
	const sixMB = 6 * 1024 * 1024;
	await older('large.pic', 0);
	await draw('large.pic', { bytes: sixMB, letter: 'a' });
	await older('large.pic', 1);
	await draw('large.pic', { bytes: sixMB, letter: 'b' });
	await older('large.pic', 2);
	await draw('large.pic', { bytes: sixMB, letter: 'c' });
	await settled();
	const largeCopies = await copies('large.pic');
	console.log(`LARGE_6MB_RESULT: entries=${largeCopies.length} latest=${largeCopies.at(-1)?.text?.slice(0, 4)}`);
	assert.equal(largeCopies.length, 3, `expected 3 copies within 40 MB budget for 6 MB file, got ${largeCopies.length}`);
	assert.ok(largeCopies.at(-1)?.text?.startsWith('bbbb'), `expected last pre-save copy, got ${largeCopies.at(-1)?.text}`);

	// Measure a 64 MB save (newest always kept, older dropped since > 40 MB).
	const sixtyFourMB = 64 * 1024 * 1024;
	await home.exec('shop-dev', 'dd if=/dev/zero bs=1048576 count=64 2>/dev/null | tr "\\0" "M" > /workspaces/shop/huge.pic');
	const cost64 = await draw('huge.pic', { text: 'after64' });
	const hugeCopies = await copies('huge.pic');
	console.log(`LARGE_64MB_RESULT: waited=${cost64.waited}ms whole=${cost64.whole}ms entries=${hugeCopies.length} size=${hugeCopies[0]?.size}`);
	assert.equal(hugeCopies.length, 1, `expected 1 copy for 64 MB file, got ${hugeCopies.length}`);
	assert.equal(hugeCopies[0]?.size, sixtyFourMB);
});

test('10 the message with Restore, when nothing fits into the Timeline, asks before losing newer work', async () => {
	await draw('quota.pic', { bytes: 0 });
	const button = await toast('quota.pic', 'Restore');
	await sleep(400);
	await draw('quota.pic', { text: 'three hours of work' });
	await fillHistory();
	try {
		await button.click();
		const firstQuestion = await until('first restore confirmation', () => shop.text('.monaco-dialog-box').then(text => text || undefined), 5_000);
		assert.match(firstQuestion, /quota\.pic/);
		await shop.clickInDialog('Restore');
		const lostWarning = await until('cannot-keep warning dialog', async () => {
			const text = await shop.text('.monaco-dialog-box');
			return text.includes('cannot be kept in the Timeline') ? text : undefined;
		}, 10_000);
		assert.match(lostWarning, /present content will be lost/);
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, 'custom-editor-cannot-keep.png'));
		// File must still hold newer work before user agrees to lose it.
		assert.equal(await read('quota.pic'), 'three hours of work');
		// Canceling leaves the newer work untouched on disk.
		await shop.clickInDialog('Cancel');
		await settled();
		assert.equal(await read('quota.pic'), 'three hours of work');
	} finally {
		await unfillHistory();
	}

	// Repeating on a second file and explicitly agreeing to lose it restores "first".
	await draw('quota2.pic', { bytes: 0 });
	const button2 = await toast('quota2.pic', 'Restore');
	await sleep(400);
	await draw('quota2.pic', { text: 'three hours of work' });
	await fillHistory();
	try {
		await button2.click();
		await until('first dialog for quota2.pic', () => shop.text('.monaco-dialog-box').then(text => text.includes('quota2.pic') || undefined), 5_000);
		await shop.clickInDialog('Restore');
		await until('cannot-keep dialog for quota2.pic', () => shop.text('.monaco-dialog-box').then(text => text.includes('cannot be kept in the Timeline') || undefined), 10_000);
		await shop.clickInDialog('Restore');
		await until('quota2.pic restored after explicit consent', async () => await read('quota2.pic') === 'first', 10_000);
	} finally {
		await unfillHistory();
	}
});

test('11 Restore Contents in the Timeline, when nothing fits into the Timeline, asks before losing newer work', async () => {
	await draw('timeline-full.pic', { text: 'second' });
	await settled();
	await draw('timeline-full.pic', { text: 'three hours of work' });
	await settled();
	await fillHistory();
	try {
		await triggerTimelineRestore();
		await shop.clickInDialog('Restore');
		const lostWarning = await until('cannot-keep warning dialog', async () => {
			const text = await shop.text('.monaco-dialog-box');
			return text.includes('cannot be kept in the Timeline') ? text : undefined;
		}, 10_000);
		assert.match(lostWarning, /timeline-full\.pic/);
		assert.match(lostWarning, /present content will be lost/);
		assert.equal(await read('timeline-full.pic'), 'three hours of work');
		await shop.clickInDialog('Cancel');
		await settled();
		assert.equal(await read('timeline-full.pic'), 'three hours of work');
		// Repeating and explicitly agreeing restores the older entry.
		await triggerTimelineRestore();
		await shop.clickInDialog('Restore');
		await until('cannot-keep dialog again', () => shop.text('.monaco-dialog-box').then(text => text.includes('cannot be kept in the Timeline') || undefined), 10_000);
		await shop.clickInDialog('Restore');
		await until('timeline-full.pic restored after explicit consent', async () => await read('timeline-full.pic') !== 'three hours of work', 10_000);
	} finally {
		await unfillHistory();
	}
});

/** Twelve saves of 4.1 MB, so the Timeline is full at the 40 MB per-file budget (10 copies, b..k, disk has l). */
async function fillBudget(name) {
	const bytes = 4_100_000;
	await older(name, 0);
	await draw(name, { bytes, letter: 'a' });
	for (let round = 1; round <= 11; round++) {
		await older(name, round);
		await draw(name, { bytes, letter: String.fromCharCode(97 + round) });
	}
	await settled();
	return copies(name);
}

test('12 the oldest copy can be restored although the Timeline is full of this file', async () => {
	const all = await fillBudget('oldest.pic');
	assert.equal(all.length, 10);
	assert.equal(all[0].text[0], 'b');
	await shop.page.evaluate(handle => {
		void globalThis.editor.commands.executeCommand('workbench.action.localHistory.restore', { handle, uri: globalThis.editor.URI.file('/workspaces/shop/oldest.pic') });
	}, all[0].id);
	await shop.clickInDialog('Restore');
	await until('oldest.pic restored to oldest copy', async () => (await read('oldest.pic'))[0] === 'b', 15_000);
	await settled();
	const left = await copies('oldest.pic');
	console.log(`OLDEST_RESTORE_RESULT: disk=${(await read('oldest.pic'))[0]} copies=${left.map(({ text }) => text?.[0]).join('')}`);
	assert.equal((await read('oldest.pic'))[0], 'b');
	assert.ok(left.some(({ text }) => text?.[0] === 'l'), `missing Before Restore copy of l: ${JSON.stringify(left)}`);
});

test('13 a stale Restore button whose copy was pruned tells the person and leaves the file untouched', async () => {
	await shop.command('notifications.clearAll');
	await draw('pruned.pic', { bytes: 0 });
	await toast('pruned.pic', 'Restore');
	await fillBudget('pruned.pic');
	assert.equal((await read('pruned.pic'))[0], 'l');
	// Open Notification Center (the older toast may no longer be floating) and click its Restore button.
	await shop.command('notifications.showList');
	const button = await until('Restore in Notification Center for pruned.pic', async () => {
		for (const item of await shop.page.$$('.notifications-center .notification-list-item')) {
			if (!(await item.evaluate(e => e.textContent ?? '')).includes('pruned.pic')) continue;
			for (const one of await item.$$('.monaco-button')) if ((await one.evaluate(e => e.textContent?.trim())) === 'Restore') return one;
		}
	}, 10_000);
	await button.click();
	await until('missing copy error notice', async () => (await shop.text('.notifications-center, .notifications-toasts')).includes("The earlier copy of 'pruned.pic' is no longer in the Timeline."), 10_000);
	await shop.command('notifications.hideList');
	await settled();
	// Disk must still hold 'l', never emptied.
	assert.equal((await read('pruned.pic'))[0], 'l');
});

for (const [number, name] of [[14, 'draft.pic'], [15, 'draft.words'], [16, 'target.pic']]) {
	test(`${number} Restore preserves unsaved edits to ${name} after an empty save`, async t => {
		t.after(async () => {
			if (!t.passed && process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `custom-editor-${name}-failure.png`));
		});
		const source = name === 'target.pic' ? 'source.pic' : name;
		await open(source);
		await until(`${source} ready`, () => shop.command('pics.replace', source, ''), 20_000);
		if (source === name) {
			await shop.command('workbench.action.files.save');
		} else {
			await shop.start('workbench.action.files.saveAs');
			const pickerHas = file => shop.page.$eval('.quick-input-widget input:focus', (input, path) => input.value === path, `/workspaces/shop/${file}`);
			await until('Save As path', () => pickerHas(source));
			await shop.selectAll();
			// Insert the whole path so the picker doesn't start loading each intermediate directory.
			await shop.page.keyboard.sendCharacter(`/workspaces/shop/${name}`);
			assert.ok(await pickerHas(name), 'Save As destination');
			await shop.press('Enter');
			await until('overwrite destination', async () => (await shop.text('.quick-input-title')).includes('target.pic already exists') && await pickerHas(name));
			await shop.press('Enter');
			await until('destination open', async () => await shop.text('.tab.active .label-name') === name);
			assert.equal(await read(source), 'source');
		}
		const button = await toast(name, 'Restore');
		assert.equal(await read(name), '');
		await until('destination ready', () => shop.command('pics.replace', name, 'new draft'));
		await until('unsaved edit and clickable Restore', async () => {
			if (await shop.text('.tab.active.dirty .label-name') !== name) return false;
			// The button appears in the DOM while its toast is still sliding into place.
			return button.evaluate(b => {
				const { x, y, width, height } = b.getBoundingClientRect();
				return !b.closest('.notification-toast').getAnimations().length && b.contains(document.elementFromPoint(x + width / 2, y + height / 2));
			});
		});
		await button.click();
		await until('restore result', async () =>
			(await shop.text('.notifications-toasts')).includes(`'${name}' has unsaved changes.`) || await read(name) !== '');
		if (process.env.SHOTS) {
			if (number === 15) await shop.page.setViewport({ width: 970, height: 785 });
			await shop.page.evaluate(() => Promise.allSettled(document.querySelector('.notifications-toasts')?.getAnimations({ subtree: true }).map(a => a.finished) ?? []));
			console.log(name, await shop.page.$$eval('.notifications-toasts .monaco-list-row', rows => rows.map(row => ({
				text: row.innerText, label: row.getAttribute('aria-label'),
			}))), await shop.text('.tab.active.dirty .label-name'));
			await shop.screenshot(path.join(process.env.SHOTS, `custom-editor-${name}.png`));
		}
		assert.equal(await read(name), '', 'Restore overwrote the file');
		assert.ok(await shop.page.$('.tab.active.dirty'), 'Restore discarded unsaved changes');
		await shop.command('workbench.action.files.save');
		assert.equal(await read(name), 'new draft');
	});
}

test('17 an edit while the extension reloads the restored file stays unsaved', async () => {
	await draw('pending.pic', { bytes: 0, editOnRevert: 'next edit' });
	const button = await toast('pending.pic', 'Restore');
	assert.equal(await read('pending.pic'), '');
	await button.press('Enter');
	await until('file restored', async () => await read('pending.pic') === 'first');
	await settled();
	assert.ok(await shop.page.$('.tab.active.dirty'), 'Restore marked the next edit as saved');
	await shop.command('workbench.action.files.save');
	assert.equal(await read('pending.pic'), 'next edit');
});

test('18 a backup completed during Restore survives a reload', async () => {
	await draw('backup.pic', { bytes: 0, holdRevert: true });
	await (await toast('backup.pic', 'Restore')).press('Enter');
	await until('revert in progress', async () => (await shop.command('pics.backup')).waiting);
	assert.equal(await read('backup.pic'), 'first');
	assert.equal(await shop.command('pics.replace', 'backup.pic', 'recover this'), true);
	const id = await until('provider backup', async () => (await shop.command('pics.backup')).saved);
	await until('working copy backup', () => shop.page.evaluate(async id => {
		const request = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
		const db = await request(indexedDB.open('vscode-web-db'));
		try {
			const files = db.transaction('vscode-userdata-store').objectStore('vscode-userdata-store');
			const keys = (await request(files.getAllKeys())).filter(key => String(key).includes('/Backups/'));
			const copies = await Promise.all(keys.map(key => request(files.get(key))));
			return copies.some(copy => new TextDecoder().decode(copy).includes(id));
		} finally { db.close(); }
	}, id));
	await shop.command('pics.resume');
	// VS Code persists the open tabs every five seconds.
	await sleep(6000);
	const state = await shop.command('pics.backup');
	console.log('Backup after Restore', state);
	assert.notEqual(state.deleted, id, 'Restore deleted the newer backup');
	assert.ok(await shop.page.$('.tab.active.dirty'));
	await shop.reload();
	await until('extension reopened the saved backup', async () => (await shop.command('pics.backup')).recovered === id, 30_000);
	await shop.command('workbench.action.files.save');
	assert.equal(await read('backup.pic'), 'recover this');
});
