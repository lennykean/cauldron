// Real archive, decompression and restore worker. Each case gets a disposable in-memory file system.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { archiveOf } from '../../desktop/src/model/folder/archive.ts';
import { opfsEditorBackupStore } from '../web/editor-backup-store.ts';
import { opfsPendingEditorRecoveryStore, runPendingEditorStartupRecovery } from '../web/editor-backup-recovery.ts';
import { prepareViewBackups, webActiveViewRegistry } from '../web/editor-backup-barrier.ts';
import { editorCheckpointView, EditorLinkLifecycle } from '../web/checkpoint-backups.ts';
import { createLiveWorkbenchBackupParticipant } from '../web/vscode-backup-participant.ts';

globalThis.onmessage = null;
// These fixtures have string keys only. No database should be opened while checking an archive.
globalThis.indexedDB = { databases: async () => [], cmp(a, b) { assert.equal(typeof a, 'string'); return a.localeCompare(b); } };
await import('../web/everything-worker.ts');

class Folder extends Map {
	kind = 'directory';
	async getDirectoryHandle(name, { create } = {}) {
		if (create && !this.has(name)) this.set(name, new Folder());
		if (!this.has(name)) throw new DOMException(name, 'NotFoundError');
		if (!(this.get(name) instanceof Folder)) throw new DOMException(name, 'TypeMismatchError');
		return this.get(name);
	}
	async getFileHandle(name, { create } = {}) {
		if (create && !this.has(name)) this.set(name, new File([], name));
		if (!this.has(name)) throw new DOMException(name, 'NotFoundError');
		if (this.get(name) instanceof Folder) throw new DOMException(name, 'TypeMismatchError');
		return {
			name, kind: 'file',
			getFile: async () => this.get(name),
			createWritable: async () => {
				let data;
				return {
					write: async bytes => { data = new File([bytes], name); },
					close: async () => this.set(name, data),
					abort: async () => {},
				};
			},
			createSyncAccessHandle: async () => ({
				truncate: () => this.set(name, new File([], name)),
				write: (bytes, { at }) => {
					if (this.full) throw new DOMException('Disk full', 'QuotaExceededError');
					this.set(name, new File([this.get(name).slice(0, at), bytes], name));
					return bytes.length;
				},
				flush() {},
				close() {},
			}),
			move: async (to, destination = name) => {
				if (this.failMove === name) throw new DOMException('Interrupted move', 'UnknownError');
				to.set(destination, this.get(name));
				this.delete(name);
			},
		};
	}
	async removeEntry(name) {
		this.delete(name);
	}
	async *entries() {
		for (const [name, entry] of this) yield [name, entry instanceof Folder ? entry : await this.getFileHandle(name)];
	}
	async *values() {
		for await (const [, entry] of this.entries()) yield entry;
	}
}

const about = { version: 1, made: '2026-12-25T00:00:00.000Z', files: 1, bytes: 5 };
const original = new Folder([['note', new File(['keep'], 'note')]]);
const backup = {
	'about.json': JSON.stringify(about),
	'databases.json': '[]',
	'local-storage.json': '{"theme":"dark"}',
	'files/note': 'hello',
};

async function start(changes = {}) {
	const root = new Folder([['cauldron', original]]);
	Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } });
	const replies = [];
	globalThis.postMessage = message => replies.push(message);
	const items = Object.entries({ ...backup, ...changes }).flatMap(([path, text]) => text === undefined ? [] : [{ path, file: new File([text], path) }]);
	const file = new File([gzipSync(await new Response(archiveOf(items)).arrayBuffer())], 'backup.tar.gz');
	const ask = async data => {
		await globalThis.onmessage({ data });
		return replies.pop();
	};
	return { root, ask, file, read: await ask({ type: 'read', file }), replace: editorCleanups => ask({ type: 'replace', editorCleanups }) };
}

const store = { name: 'notes', keyPath: null, autoIncrement: false, indexes: [], entries: [['key', 'text']] };
const database = changes => ({ 'databases.json': JSON.stringify([{ name: 'editor', version: 1, stores: [{ ...store, ...changes }] }]) });

for (const [what, changes] of Object.entries({
	'invalid date': { 'about.json': JSON.stringify({ ...about, made: 'unknown' }) },
	'invalid key path': database({ keyPath: 'one..two' }),
	'invalid index': database({ indexes: [{ name: 'index' }] }),
	'incomplete entry': database({ entries: [['key']] }),
	'invalid binary value': database({ entries: [['key', { $type: 'bytes', value: '#' }]] }),
	'missing databases': { 'databases.json': undefined },
	'missing local storage': { 'local-storage.json': undefined },
	'invalid JSON': { 'databases.json': '[' },
	'invalid database list': { 'databases.json': '{}' },
	'incomplete store': { 'databases.json': '[{"name":"editor","version":1,"stores":[{}]}]' },
	'invalid local storage': { 'local-storage.json': '[]' },
	'non-string setting': { 'local-storage.json': '{"theme":42}' },
})) {
	test('no restore offer for ' + what, async () => {
		const { read, root } = await start(changes);
		assert.deepEqual(read, { type: 'problem', text: 'Invalid backup metadata.' });
		assert.equal(root.get('cauldron'), original);
		assert.equal(root.has('coming'), false);
	});
}

for (const name of ['databases.json', 'local-storage.json', 'about.json']) {
	test('a missing staged ' + name + ' does not erase the current files', async () => {
		const { root, read, replace } = await start();
		assert.equal(read.type, 'read');
		const coming = root.get('coming');
		coming.delete(name);
		assert.equal((await replace()).type, 'problem');
		assert.equal(root.get('cauldron'), original);
		assert.equal(coming.has('replacing'), false);
	});
}

test('valid database metadata allows confirmation without touching IndexedDB stores', async () => {
	const { read, root } = await start(database({ entries: [['key', { $type: 'bytes', value: 'AQI=' }]] }));
	assert.equal(read.type, 'read');
	assert.equal(root.get('cauldron'), original);
});

test('restoring settings cannot inject cleanup requests for existing editor drafts', async () => {
	const settings = { theme: 'dark', 'cauldron-editor-cleanup:cauldron:test': 'foreign-slot' };
	const { read, replace } = await start({ 'local-storage.json': JSON.stringify(settings) });
	assert.equal(read.type, 'read');
	assert.deepEqual(await replace(), { type: 'replaced', localStorage: { theme: 'dark' }, about });
});

test('a valid backup can be confirmed and restored', async () => {
	const { root, read, replace } = await start();
	assert.deepEqual(read, { type: 'read', about });
	assert.equal(root.get('cauldron'), original);
	assert.deepEqual(await replace(), { type: 'replaced', localStorage: { theme: 'dark' }, about });
	assert.equal(await root.get('cauldron').get('note').text(), 'hello');
});

const pair = { 'about.json': JSON.stringify({ ...about, files: 2, bytes: 10 }), 'files/machine/data': 'world' };

function failOnce(folder, method, target) {
	const original = folder[method];
	folder[method] = async function (name, options) {
		if (name !== target) return original.call(this, name, options);
		delete this[method];
		throw new DOMException('Disk unavailable', 'UnknownError');
	};
}

for (const [what, damage] of Object.entries({
	'missing files folder': coming => coming.delete('files'),
	'missing nested file': coming => coming.get('files').get('machine').delete('data'),
	'truncated nested file': coming => coming.get('files').get('machine').set('data', new File(['wor'], 'data')),
	'unreadable files folder': coming => failOnce(coming, 'getDirectoryHandle', 'files'),
	'unreadable nested file': coming => failOnce(coming.get('files').get('machine'), 'getFileHandle', 'data'),
	'unreadable emptied marker': coming => failOnce(coming, 'getFileHandle', 'emptied'),
	'wrong marker type': coming => coming.set('emptied', new Folder()),
})) {
	test(what + ' stops replacement before either marker or the original disk changes', async () => {
		const { root, read, replace } = await start(pair);
		assert.equal(read.type, 'read');
		const coming = root.get('coming');
		damage(coming);
		const emptied = coming.get('emptied');
		const result = await replace();
		assert.equal(root.get('cauldron'), original);
		assert.equal(await original.get('note').text(), 'keep');
		assert.equal(coming.has('replacing'), false);
		assert.equal(coming.get('emptied'), emptied);
		assert.equal(result.type, 'problem');
		if (what.startsWith('unreadable')) assert.equal(result.text, 'Disk unavailable');
	});
}

async function interrupt() {
	const session = await start(pair);
	const { root, read, replace } = session;
	assert.equal(read.type, 'read');
	const coming = root.get('coming');
	const machine = coming.get('files').get('machine');
	machine.failMove = 'data';
	assert.deepEqual(await replace(), { type: 'problem', text: 'Interrupted move' });
	delete machine.failMove;
	assert.ok(coming.has('replacing') && coming.has('emptied'));
	assert.equal(coming.get('files').has('note'), false);
	assert.equal(await root.get('cauldron').get('note').text(), 'hello');
	assert.equal(await machine.get('data').text(), 'world');
	return { ...session, coming, machine };
}

test('a marker lookup error after the first move leaves the restore resumable', async () => {
	const { root, replace, coming } = await interrupt();
	const moved = root.get('cauldron').get('note');
	failOnce(coming, 'getFileHandle', 'emptied');
	const result = await replace();
	assert.equal(root.get('cauldron').get('note'), moved);
	assert.deepEqual(result, { type: 'problem', text: 'Disk unavailable' });
	assert.equal((await replace()).type, 'replaced');
	assert.equal(root.get('cauldron').get('note'), moved);
	assert.equal(await root.get('cauldron').get('machine').get('data').text(), 'world');
	// A restart after the last move but before applying settings also has to work.
	assert.equal((await replace()).type, 'replaced');
	assert.equal(root.get('cauldron').get('note'), moved);
});

for (const [what, damage] of Object.entries({
	'missing remaining file': ({ machine }) => machine.delete('data'),
	'truncated moved file': ({ root }) => root.get('cauldron').set('note', new File(['he'], 'note')),
	'duplicate path with matching totals': ({ coming, machine }) => {
		machine.delete('data');
		coming.get('files').set('note', new File(['world'], 'note'));
	},
})) {
	test(what + ' blocks a partial restore without changing either side', async () => {
		const session = await interrupt();
		const { root, coming, replace, machine } = session;
		damage(session);
		const moved = root.get('cauldron').get('note');
		const pending = machine.get('data');
		assert.equal((await replace()).type, 'problem');
		assert.equal(root.get('cauldron').get('note'), moved);
		assert.equal(machine.get('data'), pending);
		assert.ok(coming.has('replacing') && coming.has('emptied'));
	});
}

test('an empty backup needs no files folder', async () => {
	const { root, read, replace } = await start({ 'about.json': JSON.stringify({ ...about, files: 0, bytes: 0 }), 'files/note': undefined });
	assert.equal(read.type, 'read');
	assert.equal(root.get('coming').has('files'), false);
	assert.equal((await replace()).type, 'replaced');
	assert.equal(root.get('cauldron')?.size ?? 0, 0);
});

test('legacy checkpoints count in the archive but stay off the restored disk', async () => {
	const { root, read, replace } = await start({
		...pair,
		'about.json': JSON.stringify({ ...about, files: 3, bytes: 13 }),
		'files/machine/suspend.epoch': 'old',
	});
	assert.equal(read.type, 'read');
	assert.equal(root.get('coming').get('files').get('machine').has('suspend.epoch'), false);
	assert.equal((await replace()).type, 'replaced');
	assert.equal((await replace()).type, 'replaced');
	assert.deepEqual([...root.get('cauldron').get('machine').keys()], ['data']);
});

for (const type of ['read', 'forget', 'finish']) {
	test(type + ' cannot discard a partially moved backup', async () => {
		const { root, ask, file, coming, replace } = await interrupt();
		const result = await ask({ type, file });
		assert.equal(root.get('coming'), coming);
		assert.ok(coming.has('replacing') && coming.has('emptied'));
		assert.equal(result.type, 'problem');
		assert.equal((await replace()).type, 'replaced');
		assert.equal(await root.get('cauldron').get('machine').get('data').text(), 'world');
	});
}

for (const target of ['coming', 'replacing']) {
	test('a read error looking up ' + target + ' cannot trigger cleanup of an existing restore', async () => {
		const { root, ask, file, coming } = await interrupt();
		if (target === 'coming') failOnce(root, 'getDirectoryHandle', 'coming');
		else failOnce(coming, 'getFileHandle', 'replacing');
		const result = await ask({ type: 'read', file });
		assert.equal(root.get('coming'), coming);
		assert.deepEqual(result, { type: 'problem', text: 'Disk unavailable' });
	});
}

test('cancellation cannot overlap a restore before the first marker is written', async () => {
	const { root, ask, replace } = await start();
	const restore = replace();
	const cancel = await ask({ type: 'forget' });
	assert.equal((await restore).type, 'replaced');
	assert.equal(cancel.type, 'problem');
	assert.equal(await root.get('cauldron').get('note').text(), 'hello');
	assert.ok(root.get('coming').has('replacing'));
});

test('the cancellation request clears an unconfirmed backup only', async () => {
	const { root, ask, file, replace } = await start();
	assert.deepEqual(await ask({ type: 'forget' }), { type: 'forgotten' });
	assert.equal(root.has('coming'), false);
	assert.equal(root.get('cauldron'), original);
	assert.equal((await ask({ type: 'read', file })).type, 'read');
	assert.equal((await replace()).type, 'replaced');
	assert.equal((await ask({ type: 'forget' })).type, 'problem');
	assert.ok(root.get('coming').has('replacing'));
	assert.deepEqual(await ask({ type: 'finish' }), { type: 'forgotten' });
	assert.equal(root.has('coming'), false);
});

test('finish can retry failures on either side of committing the restore', async () => {
	const { root, ask, replace } = await start();
	const finish = () => ask({ type: 'finish' });
	assert.equal((await replace()).type, 'replaced');
	const coming = root.get('coming');
	failOnce(coming, 'removeEntry', 'replacing');
	assert.deepEqual(await finish(), { type: 'problem', text: 'Disk unavailable' });
	assert.ok(coming.has('replacing') && coming.has('emptied'));
	failOnce(root, 'removeEntry', 'coming');
	assert.deepEqual(await finish(), { type: 'problem', text: 'Disk unavailable' });
	assert.equal(coming.has('replacing'), false);
	assert.deepEqual(await finish(), { type: 'forgotten' });
	assert.equal(root.has('coming'), false);
	assert.deepEqual(await finish(), { type: 'forgotten' });
	assert.equal(await root.get('cauldron').get('note').text(), 'hello');
});

for (const name of ['replacing', 'emptied']) {
	test('reading an archive cannot set the ' + name + ' marker', async () => {
		const { root, read } = await start({ [name]: '' });
		assert.equal(read.type, 'problem');
		assert.equal(root.has('coming'), false);
		assert.equal(root.get('cauldron'), original);
	});
}

const folder = 'cauldron';
const workspaceId = 'environment-shop';
const viewId = 'workspace:environment-shop:original';
const draft = { viewId, id: 'file:///workspaces/shop/note', untitled: false, revision: 1, content: 'Old shop draft.' };

async function oldProject() {
	const session = await start();
	const store = opfsEditorBackupStore(folder);
	const pending = opfsPendingEditorRecoveryStore(folder);
	const old = await store.writeBackup(draft);
	const discarded = await store.writeBackup({ ...draft, id: 'untitled:Untitled-1', untitled: true, content: 'Discarded.' });
	await store.discardCopy(viewId, discarded.id);
	const restorable = await store.listRestorable();
	assert.deepEqual(restorable.map(copy => copy.backupKey), [old.backupKey]);
	const manifest = { barrierRequestId: 'old', capturedAt: 1, views: [], restorable };
	await pending.schedule({ workspaceId, recoveryId: 'old', requestedAt: 1, manifest });
	const notes = { 'cauldron-editor-cleanup:cauldron:receipt': JSON.stringify({
		viewId, id: draft.id, typeId: '', reason: 'discard', keys: [old.backupKey],
	}) };
	const drafts = session.root.get('cauldron-editor-backups.cauldron');
	const saved = new Map(drafts);
	const history = () => [...drafts].filter(([name]) => name.startsWith('before-')).map(([, entry]) => entry);
	async function checkHistory() {
		assert.equal(history().length, 1);
		const [previous] = history();
		for (const [name, file] of saved) assert.equal(previous.get(name), file, name);
		assert.deepEqual(JSON.parse(await previous.get('cleanup.json').text()), notes);
		return previous;
	}
	return { ...session, old, notes, drafts, history, checkHistory, saved };
}

test('inspecting and cancelling a replacement leave the same project drafts pending', async () => {
	const { ask, file, drafts, saved, old } = await oldProject();
	assert.equal((await ask({ type: 'read', file })).type, 'read');
	assert.equal((await ask({ type: 'forget' })).type, 'forgotten');
	assert.deepEqual(new Map(drafts), saved);
	assert.equal((await opfsPendingEditorRecoveryStore(folder).read(workspaceId)).recoveryId, 'old');
	assert.equal((await opfsEditorBackupStore(folder).readBackup(old.backupKey)).text, draft.content);
});

test('a replacement isolates old drafts from the same workspace, its next Suspend and its next export', async () => {
	const { ask, root, replace, old, notes, checkHistory, history, file } = await oldProject();
	const other = new Folder([['unrelated', new File(['other'], 'unrelated')]]);
	root.set('cauldron-editor-backups.other', other);
	assert.equal((await replace(notes)).type, 'replaced');
	assert.deepEqual(await ask({ type: 'finish' }), { type: 'forgotten' });
	const store = opfsEditorBackupStore(folder);
	const pending = opfsPendingEditorRecoveryStore(folder);
	const writes = [];
	const outcome = await runPendingEditorStartupRecovery({
		folder, workspaceId, store, bridge: { restoreGenerationBackups: async entries => writes.push(...entries) },
	});
	assert.equal(outcome.status, 'none');
	assert.deepEqual(writes, []);
	assert.equal(await pending.read(workspaceId), undefined);
	assert.equal(await store.readBackup(old.backupKey), undefined);
	assert.deepEqual(await store.listRestorable(), []);
	assert.equal(root.get('cauldron-editor-backups.other'), other);
	const previous = await checkHistory();
	const { stream } = await ask({ type: 'save', localStorage: { ...notes, theme: 'dark' } });
	const tar = gunzipSync(await new Response(stream).arrayBuffer()).toString();
	assert.ok(tar.includes('files/note'));
	for (const text of [old.backupKey, draft.content, 'pending-recovery.', 'cauldron-editor-', 'before-']) assert.ok(!tar.includes(text), text);

	const next = await store.writeBackup({ ...draft, content: 'New shop draft.' });
	const reopened = opfsEditorBackupStore(folder);
	assert.deepEqual((await reopened.listRestorable()).map(copy => copy.backupKey), [next.backupKey]);
	assert.equal((await reopened.readBackup(next.backupKey)).text, 'New shop draft.');
	assert.equal((await ask({ type: 'read', file })).type, 'read');
	assert.equal((await replace()).type, 'replaced');
	assert.equal(history().length, 2);
	assert.ok(history().includes(previous));
	assert.equal(await previous.get(old.backupKey + '.bin').text(), draft.content);
	assert.deepEqual(await reopened.listRestorable(), []);
});

test('a failed draft move resumes in the same folder after reload, before replacing the disk', async () => {
	const { root, notes, replace, old, drafts, history, checkHistory } = await oldProject();
	drafts.failMove = old.backupKey + '.meta.json';
	assert.deepEqual(await replace(notes), { type: 'problem', text: 'Interrupted move' });
	const [previous] = history();
	assert.equal(await previous.get(old.backupKey + '.bin').text(), draft.content);
	assert.equal(root.get('cauldron'), original);
	assert.ok(root.get('coming').has('replacing'));
	assert.equal(root.get('coming').has('emptied'), false);
	delete drafts.failMove;
	await import('../web/everything-worker.ts?after-interrupted-move');
	assert.equal((await replace(notes)).type, 'replaced');
	// After settings clear, a retry may no longer receive the old cleanup requests.
	await import('../web/everything-worker.ts?after-settings');
	assert.equal((await replace()).type, 'replaced');
	assert.equal(await checkHistory(), previous);
	assert.deepEqual(await opfsEditorBackupStore(folder).listRestorable(), []);
	assert.equal(await opfsPendingEditorRecoveryStore(folder).read(workspaceId), undefined);
});

test('quota failure before retaining cleanup receipts leaves both stores and cancellation intact', async () => {
	const { root, ask, notes, replace, drafts, saved } = await oldProject();
	const coming = root.get('coming');
	coming.full = true;
	assert.equal((await replace(notes)).type, 'problem');
	assert.equal(root.get('cauldron'), original);
	assert.equal(coming.has('replacing'), false);
	assert.deepEqual(new Map(drafts), saved);
	assert.equal((await ask({ type: 'forget' })).type, 'forgotten');
});

for (const [what, damage] of Object.entries({
	'missing file': (saved, name) => saved.delete(name),
	'truncated file': (saved, name) => saved.set(name, new File(['short'], name)),
	'folder in place of a file': (saved, name) => saved.set(name, new Folder()),
	'duplicate file': (saved, name, drafts) => drafts.set(name, saved.get(name)),
	'late write': (saved, name, drafts) => drafts.set('late.bin', new File(['late'], 'late.bin')),
})) {
	test('a ' + what + ' in the interrupted draft move blocks replacement', async () => {
		const { root, notes, replace, old, drafts, history } = await oldProject();
		drafts.failMove = old.backupKey + '.meta.json';
		assert.equal((await replace(notes)).type, 'problem');
		delete drafts.failMove;
		const [previous] = history();
		damage(previous, old.backupKey + '.bin', drafts);
		const remaining = new Map(drafts);
		assert.equal((await replace(notes)).type, 'problem');
		assert.equal(root.get('cauldron'), original);
		assert.deepEqual(new Map(drafts), remaining);
		assert.ok(root.get('coming').has('replacing'));
		assert.equal(root.get('coming').has('emptied'), false);
	});
}

test('an inaccessible editor store stops confirmation before publishing the replacement marker', async () => {
	const { root, drafts, replace, saved } = await oldProject();
	failOnce(root, 'getDirectoryHandle', 'cauldron-editor-backups.cauldron');
	assert.deepEqual(await replace(), { type: 'problem', text: 'Disk unavailable' });
	assert.equal(root.get('cauldron'), original);
	assert.deepEqual(new Map(drafts), saved);
	assert.equal(root.get('coming').has('replacing'), false);
});

test('a stopped workbench with a late draft write must close before replacement', async () => {
	const { ask, file, root, replace } = await start();
	const store = opfsEditorBackupStore(folder);
	const release = await webActiveViewRegistry(folder).register(viewId);
	const started = Promise.withResolvers();
	const delayed = Promise.withResolvers();
	const cancel = new AbortController();
	const participant = createLiveWorkbenchBackupParticipant({
		viewId, store, listLiveDirty: () => [draft], setCaptureLocked() {},
		flushStorage: async () => {},
		persistVsCodeBackup: () => {
			started.resolve();
			return delayed.promise;
		},
	});
	const pending = prepareViewBackups(participant, cancel.signal);
	await started.promise;
	cancel.abort();
	const result = await replace();
	// An already captured buffer can reach OPFS after the backup owner stops.
	delayed.resolve(draft.content);
	await assert.rejects(pending, { name: 'AbortError' });
	release();
	assert.equal((await store.listRestorable()).length, 1);
	assert.deepEqual(result, { type: 'editor-busy' });
	assert.equal(root.get('cauldron'), original);
	assert.equal(root.get('coming').has('replacing'), false);
	assert.equal((await ask({ type: 'read', file })).type, 'read');
	assert.equal((await replace()).type, 'replaced');
	assert.deepEqual(await store.listRestorable(), []);
});

test('only a Suspend owner for this disk blocks replacement', async () => {
	const { root, replace } = await start();
	const releaseOther = await webActiveViewRegistry('other').register('unrelated');
	const releaseOwner = await webActiveViewRegistry(folder).acquireOwnerLock('cauldron-editor-backup-owner:cauldron:test');
	try {
		const result = await replace();
		releaseOwner();
		assert.deepEqual(result, { type: 'editor-busy' });
		assert.equal(root.get('cauldron'), original);
		assert.equal((await replace()).type, 'replaced');
	} finally {
		releaseOwner();
		releaseOther();
	}
});

test('an idle add-on page allows replacement, an admitted workbench awaiting startup does not', async t => {
	const { replace } = await start();
	const running = Promise.withResolvers();
	globalThis.window = new EventTarget();
	t.after(() => {
		window.dispatchEvent(new Event('pagehide'));
		delete globalThis.window;
	});
	editorCheckpointView(folder, assert.fail, new EditorLinkLifecycle(), async () => {}, running.promise);
	await new Promise(resolve => setImmediate(resolve));
	const views = webActiveViewRegistry(folder);
	assert.deepEqual(await views.listBlocked(), []);
	assert.equal((await replace()).type, 'replaced');
	const next = await start();
	running.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal((await views.listBlocked()).length, 1);
	assert.deepEqual(await next.replace(), { type: 'editor-busy' });
	assert.equal(next.root.get('cauldron'), original);
});

for (const interrupted of [false, true]) test(`an editor starting during replacement cannot read earlier drafts (interrupted ${interrupted})`, async t => {
	const { ask, notes, drafts, old, replace, checkHistory } = await oldProject();
	globalThis.window = new EventTarget();
	t.after(() => {
		window.dispatchEvent(new Event('pagehide'));
		delete globalThis.window;
	});
	const writes = [];
	let mounted;
	await navigator.locks.request('cauldron-editor-admission:cauldron', async () => {
		const view = editorCheckpointView(folder, assert.fail, new EditorLinkLifecycle(), async () => {});
		mounted = view.run({
			verifyHotExitWith: () => () => {}, onDidClean: () => () => {},
			restoreGenerationBackups: async entries => writes.push(...entries),
		}, workspaceId);
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(writes, []);
		if (interrupted) {
			drafts.failMove = old.backupKey + '.bin';
			assert.equal((await replace(notes)).type, 'problem');
			return;
		}
		assert.equal((await replace(notes)).type, 'replaced');
		assert.equal((await ask({ type: 'finish' })).type, 'forgotten');
	});
	if (interrupted) {
		await assert.rejects(mounted, /Restore in progress/);
		delete drafts.failMove;
		assert.equal((await replace(notes)).type, 'replaced');
		assert.equal((await ask({ type: 'finish' })).type, 'forgotten');
	} else await mounted;
	assert.deepEqual(writes, []);
	await checkHistory();
});
