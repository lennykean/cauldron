// Run VS Code's backup trackers with a controlled clock. The working copies and storage are stand-ins.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { root, vscodeVersion, workDir } from '../scripts/paths.mjs';

// The shared tree may have another worktree's patches. Take just the two files from our version.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-backups-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const version = 'vscode-' + vscodeVersion;
const files = ['common', 'browser'].map(kind => 'src/vs/workbench/services/workingCopy/' + kind + '/workingCopyBackupTracker.ts');
execFileSync('tar', ['-xzf', path.join(workDir, version + '.tar.gz'), '-C', temp, '--strip-components=1', ...files.map(file => version + '/' + file)]);
const patches = path.join(root, 'patches');
for (const patch of fs.readdirSync(patches).filter(name => name.endsWith('.patch')).sort()) {
	execFileSync('git', ['apply', ...files.map(file => '--include=' + file), path.join(patches, patch)], { cwd: temp });
}

// Supply the service imports and constructor arguments directly, without VS Code's dependency injection.
const source = files.map(file => fs.readFileSync(path.join(temp, file), 'utf8')
	.replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/@I\w+ /g, '')).join('\n');
const tracker = new Function('Disposable', 'CancellationTokenSource', 'toDisposable', 'WorkingCopyCapabilities',
	'LifecyclePhase', 'BaseTextEditorModel', 'mainWindow', 'addDisposableListener',
	stripTypeScriptTypes(source, { mode: 'transform' }) + '\nreturn BrowserWorkingCopyBackupTracker;');

class Disposable {
	_register(d) { return d; }
}
class Token {
	token = { isCancellationRequested: false };
	cancel() { this.token.isCancellationRequested = true; }
	dispose() {}
}
class TextModel {
	isResolved() { return true; }
}

function setup(t, { untitled, provider, delay, fail, lookupFails, deleteFails } = {}) {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const document = new EventTarget(), snapshots = [], writes = [], errors = [];
	const Tracker = tracker(Disposable, Token, dispose => ({ dispose }), { Untitled: 2 }, { Restored: 3 }, TextModel,
		{ document }, (node, event, fn) => node.addEventListener(event, fn));
	let before, will, changed, dirty, committed, text, release, pendingDiscard, pendingWrite;
	const copy = Object.assign(provider ? {} : new TextModel(), {
		typeId: '', resource: untitled ? 'untitled:Untitled-1' : 'file:///note',
		capabilities: untitled ? 2 : 0, backupDelay: delay,
		isModified: () => !!text, isDirty: () => !!text,
		async backup() {
			const content = text;
			snapshots.push(content);
			if (fail) { fail = false; throw new Error('snapshot failed'); }
			if (release) await release.promise;
			return { content };
		},
	});
	const storage = {
		async backup(_, content, version) {
			if (pendingWrite) await pendingWrite.promise;
			writes.push(content);
			committed = version;
		},
		async discardBackup(_, token) {
			if (pendingDiscard) await pendingDiscard.promise;
			if (token.isCancellationRequested) return;
			if (deleteFails) throw new Error('delete failed');
			committed = undefined;
		},
		hasBackupSync: (_, version) => committed !== undefined && (version === undefined || version === committed),
	};
	const copies = {
		get(id) {
			if (lookupFails) throw new Error('lookup failed');
			return id.resource === copy.resource && id.typeId === copy.typeId ? copy : undefined;
		},
		get modifiedWorkingCopies() { return text ? [copy] : []; },
		onDidRegister() {}, onDidUnregister() {},
		onDidChangeDirty(fn) { dirty = fn; }, onDidChangeContent(fn) { changed = fn; },
	};
	const lifecycle = {
		when: () => new Promise(() => {}),
		onBeforeShutdown(fn) { before = fn; }, onWillShutdown(fn) { will = fn; },
	};
	const log = { trace() {}, warn() {}, error(e) { errors.push(e.message); } };
	new Tracker(storage, { isHotExitEnabled: true, hasShortAutoSaveDelay: () => false }, copies, lifecycle, log, { onDidRegisterHandler() {} }, {});
	return {
		snapshots, writes, errors,
		edit(value) { text = value; changed(copy); },
		save() { text = undefined; dirty(copy); },
		holdDiscard() { pendingDiscard = Promise.withResolvers(); return pendingDiscard.resolve; },
		holdWrite() { pendingWrite = Promise.withResolvers(); return pendingWrite.resolve; },
		get stored() { return committed !== undefined; },
		shutdown() { will(); },
		hold() { release = Promise.withResolvers(); return release.resolve; },
		hide() { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); },
		veto() {
			let answer;
			before({ finalVeto: fn => { answer = fn(); } });
			return answer;
		},
		async advance(ms) { t.mock.timers.tick(ms); await setImmediate(); },
	};
}

test('closing during a queued discard warns only until its native backup is removed', async t => {
	const f = setup(t);
	f.edit('earlier');
	await f.advance(1000);
	assert.ok(f.stored);
	const release = f.holdDiscard();
	f.save();
	assert.equal(f.veto(), true);
	// Cancel the close, wait for storage, then try again.
	release();
	await f.advance(0);
	assert.equal(f.stored, false);
	assert.equal(f.veto(), false);
	f.shutdown();
	assert.deepEqual(f.errors, []);
});

test('the first native write can commit after cancellation while discard waits behind it', async t => {
	const f = setup(t);
	const finishWrite = f.holdWrite();
	const release = f.holdDiscard();
	f.edit('earlier');
	await f.advance(1000);
	f.save();
	assert.equal(f.stored, false);
	assert.equal(f.veto(), true);
	finishWrite();
	await f.advance(0);
	assert.equal(f.stored, true);
	assert.equal(f.veto(), true);
	release();
	await f.advance(0);
	assert.equal(f.stored, false);
	assert.equal(f.veto(), false);
});

test('a snapshot canceled before writing cannot trigger a discard warning', async t => {
	const f = setup(t);
	const finishSnapshot = f.hold();
	const release = f.holdDiscard();
	f.edit('earlier');
	await f.advance(1000);
	f.save();
	assert.equal(f.veto(), false);
	finishSnapshot();
	release();
	await f.advance(0);
	assert.deepEqual(f.writes, []);
});

test('a fast close without a native backup needs no discard warning', async t => {
	const f = setup(t);
	const release = f.holdDiscard();
	f.edit('quick');
	f.save();
	assert.equal(f.veto(), false);
	f.shutdown();
	release();
	await f.advance(1000);
	assert.deepEqual(f.writes, []);
	assert.equal(f.stored, false);
});

test('an edit superseding a queued discard retains its newer native backup', async t => {
	const f = setup(t);
	f.edit('earlier');
	await f.advance(1000);
	const release = f.holdDiscard();
	f.save();
	f.edit('later');
	await f.advance(1000);
	assert.equal(f.veto(), false);
	release();
	await f.advance(0);
	assert.deepEqual(f.writes, ['earlier', 'later']);
	assert.ok(f.stored);
	assert.equal(f.veto(), false);
});

test('a failed native discard is logged and cannot veto every future close', async t => {
	const f = setup(t, { deleteFails: true });
	f.edit('earlier');
	await f.advance(1000);
	const release = f.holdDiscard();
	f.save();
	assert.equal(f.veto(), true);
	release();
	await f.advance(0);
	assert.deepEqual(f.errors, ['delete failed']);
	assert.ok(f.stored);
	assert.equal(f.veto(), false);
});

for (const untitled of [false, true]) {
	test((untitled ? 'untitled' : 'existing') + ' text starts at the warning and keeps the veto until stored', async t => {
		const f = setup(t, { untitled });
		f.edit('one');
		await f.advance(999);
		assert.deepEqual(f.snapshots, []);
		const release = f.hold();
		assert.equal(f.veto(), true);
		assert.deepEqual(f.snapshots, ['one']);
		f.hide();
		await f.advance(1);
		assert.equal(f.veto(), true);
		assert.deepEqual(f.writes, []);
		release();
		await f.advance(0);
		assert.deepEqual(f.writes, ['one']);
		assert.equal(f.veto(), false);
		assert.deepEqual(f.errors, []);
	});
}

test('a failed early snapshot leaves one ordinary attempt if the user stays', async t => {
	const f = setup(t, { fail: true });
	f.edit('latest');
	await f.advance(400);
	f.hide();
	await f.advance(0);
	assert.deepEqual(f.errors, ['snapshot failed']);
	assert.equal(f.veto(), true);
	await f.advance(599);
	assert.deepEqual(f.snapshots, ['latest']);
	await f.advance(1);
	assert.deepEqual(f.writes, ['latest']);
	assert.equal(f.veto(), false);
});

for (const save of [false, true]) {
	test((save ? 'save' : 'another edit') + ' supersedes a pending snapshot', async t => {
		const f = setup(t);
		const release = f.hold();
		f.edit('first');
		f.hide();
		assert.deepEqual(f.snapshots, ['first']);
		if (save) f.save();
		else f.edit('second');
		release();
		await f.advance(999);
		assert.deepEqual(f.writes, []);
		await f.advance(1);
		assert.deepEqual(f.writes, save ? [] : ['second']);
		assert.deepEqual(f.errors, []);
	});
}

for (const [name, options] of [['custom editor', { provider: true }], ['explicit delay', { delay: 1000 }]]) {
	test(name + ' keeps its own schedule', async t => {
		const f = setup(t, options);
		f.edit('first');
		f.hide();
		assert.equal(f.veto(), true);
		await f.advance(999);
		assert.deepEqual(f.snapshots, []);
		await f.advance(1);
		assert.deepEqual(f.writes, ['first']);
		assert.deepEqual(f.errors, []);
	});
}

test('a failed lookup still warns and leaves the scheduled backup', async t => {
	const f = setup(t, { lookupFails: true });
	f.edit('first');
	assert.equal(f.veto(), true);
	assert.deepEqual(f.errors, ['lookup failed']);
	await f.advance(1000);
	assert.deepEqual(f.writes, ['first']);
	assert.equal(f.veto(), false);
});
