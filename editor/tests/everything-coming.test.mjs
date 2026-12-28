// Node's Web Locks and an in-memory OPFS directory. No browser data is opened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as recovery from '../web/everything-coming.ts';

const { SAVING, ENGINE } = recovery;
const folder = 'cauldron-folder:cauldron';
const admission = 'cauldron-editor-admission:cauldron';
const missing = new DOMException('missing', 'NotFoundError');

function stage(t) {
	const state = { removed: 0, replacing: true };
	const root = {
		async getDirectoryHandle(name) {
			assert.equal(name, 'coming');
			if (state.directoryError) throw state.directoryError;
			return {
				async getFileHandle(name) {
					assert.equal(name, 'replacing');
					if (state.markerError) throw state.markerError;
					if (!state.replacing) throw missing;
					return {};
				},
			};
		},
		async removeEntry(name, options) {
			assert.equal(name, 'coming');
			assert.equal(options.recursive, true);
			state.removed++;
			if (state.removeError) throw state.removeError;
		},
	};
	Object.defineProperty(navigator, 'storage', { configurable: true, value: {
		async getDirectory() {
			if (state.rootError) throw state.rootError;
			return root;
		},
	} });
	t.after(() => Reflect.deleteProperty(navigator, 'storage'));
	return state;
}

test('only a missing staging directory or marker means no pending restore', async t => {
	const state = stage(t);
	assert.equal(await recovery.isWaiting(), true);
	state.directoryError = missing;
	assert.equal(await recovery.isWaiting(), false);
	state.directoryError = undefined;
	state.replacing = false;
	assert.equal(await recovery.isWaiting(), false);
	state.rootError = missing;
	await assert.rejects(recovery.isWaiting(), missing);
});

for (const point of ['rootError', 'directoryError', 'markerError']) {
	test('uncertain restore status blocks cleanup on ' + point, async t => {
		const state = stage(t);
		state[point] = new DOMException('unreadable', point === 'markerError' ? 'TypeMismatchError' : 'UnknownError');
		await assert.rejects(recovery.isWaiting(), state[point]);
		await assert.rejects(recovery.forgetRest(), state[point]);
		assert.equal(state.removed, 0);
	});
}

test('cleanup rechecks the marker after a queued lock grant', async t => {
	const state = stage(t);
	state.replacing = false;
	let cleanup;
	await navigator.locks.request(SAVING, async () => {
		assert.equal(await recovery.isWaiting(), false);
		cleanup = recovery.forgetRest();
		state.replacing = true;
	});
	await cleanup;
	assert.equal(state.removed, 0);
});

test('a backup in progress keeps even unconfirmed staging files', async t => {
	const state = stage(t);
	state.replacing = false;
	await navigator.locks.request(ENGINE, () => recovery.forgetRest());
	assert.equal(state.removed, 0);
	await recovery.forgetRest();
	assert.equal(state.removed, 1);
});

test('the backup owner can clear stale staging but must retain an interrupted replacement', async t => {
	const state = stage(t);
	assert.equal(await recovery.prepareRecovery(), true);
	assert.equal(state.removed, 0);
	state.replacing = false;
	state.removeError = new DOMException('busy', 'NoModificationAllowedError');
	await assert.rejects(recovery.prepareRecovery(), state.removeError);
	state.removeError = undefined;
	assert.equal(await recovery.prepareRecovery(), false);
	assert.equal(state.removed, 2);
});

test('failed backup lock requests leave no queued owner and release outer locks', { timeout: 2000 }, async () => {
	for (const name of [SAVING, ENGINE, folder, admission]) {
		await navigator.locks.request(name, async () => {
			assert.equal(await recovery.takeEngine(20), false, name);
			const { held } = await navigator.locks.query();
			assert.deepEqual(held.map(lock => lock.name), [name]);
		});
		// Node 25 lists the aborted request until the holder leaves and the next request runs.
		await navigator.locks.request(name, () => {});
		assert.deepEqual(await navigator.locks.query(), { held: [], pending: [] });
	}
});

test('backup holds both web and add-on engine locks together after a retry', async () => {
	// As in a backup tab, the locks live until this test process exits.
	assert.equal(await recovery.takeEngine(1000), true);
	const { held } = await navigator.locks.query();
	assert.deepEqual(held.map(lock => lock.name).sort(), [SAVING, ENGINE, folder, admission].sort());
	for (const name of [ENGINE, folder, admission]) {
		await navigator.locks.request(name, { ifAvailable: true }, lock => assert.equal(lock, null));
	}
});
