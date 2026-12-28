// Run the warning action with controlled file and editor changes between awaits.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const source = readFileSync(new URL('../overlay/src/vs/workbench/contrib/customEditor/common/customEditorHistory.ts', import.meta.url), 'utf8')
	.replace(/^import .*$/gm, '').replace(/^export /gm, '');
const imports = {
	SaveSourceRegistry: { registerSource: name => name },
	localize: (_, text, name) => text.replace('{0}', name),
	basename: resource => String(resource),
	FileOperationResult: { FILE_NOT_FOUND: 1 },
	toFileOperationResult: error => error.fileOperationResult,
	CancellationTokenSource: class { token = {}; dispose() {} },
	ResourceGlobMatcher: class { matches() { return false; } dispose() {} },
	Severity: { Warning: 2 },
};

async function setup() {
	const target = { scheme: 'file', toString: () => 'target.pic' };
	const state = {
		disk: 'original', mtime: 2, models: [], dirty: false, writes: [], reverts: [], notices: [],
		confirm() {}, lookup() {}, write() {},
	};
	let action;
	const accessor = { get: service => service };
	const instantiation = { invokeFunction: fn => fn(accessor) };
	const services = {
		IInstantiationService: instantiation,
		IFileService: {
			async resolve() {
				if (state.error) throw state.error;
				return { size: state.disk.length, mtime: state.mtime, etag: `${state.mtime}:${state.disk.length}` };
			},
			async readFile() { return { value: 'original' }; },
			async writeFile(resource, data) {
				state.writes.push(String(resource));
				state.disk = data;
				state.write();
			},
		},
		ICustomEditorService: { models: { async getAllModels(resource) {
			state.lookup();
			return resource === target ? state.models : [];
		} } },
		IWorkingCopyService: { isDirty: resource => resource === target && state.dirty },
		IDialogService: { confirm: async () => { state.confirm(); return { confirmed: true }; } },
		INotificationService: {
			prompt: (_, message, [restore]) => { action = restore; },
			error: message => state.notices.push(message),
			warn: message => state.notices.push(message),
		},
		ILogService: { error() {}, warn() {} },
		IPathService: { defaultUriScheme: 'file' },
		IWorkingCopyHistoryService: { getEntries: async () => [], addEntry: async () => ({ location: 'copy' }) },
		IConfigurationService: { getValue: () => true, inspect: () => ({}) },
		IWorkspaceContextService: {}, IExtensionService: {},
	};
	const args = { ...imports, ...services };
	const history = new Function(...Object.keys(args), stripTypeScriptTypes(source) +
		'\nreturn { saveWithCustomEditorHistory, keepFileBeforeRestore };')(...Object.values(args));
	await history.saveWithCustomEditorHistory(accessor, {
		resource: target, viewType: 'pics', revert: async () => state.reverts.push('source.pic'),
	}, async () => { state.disk = ''; return true; }, saved => saved);
	assert.equal(action.label, 'Restore');
	state.restore = async () => { action.run(); await setImmediate(); };
	state.keep = () => history.keepFileBeforeRestore(instantiation, target);
	state.open = () => {
		const model = { dirty: false, isDirty: () => model.dirty, revert: async () => state.reverts.push('target.pic') };
		state.models.push(model);
		return model;
	};
	return state;
}

test('Restore after Save As refreshes only the open destination, never the source', async () => {
	const state = await setup();
	state.open();
	await state.restore();
	assert.deepEqual(state.writes, ['target.pic']);
	assert.deepEqual(state.reverts, ['target.pic']);
});

for (const editor of ['custom', 'text']) {
	test(`a dirty ${editor} editor on the destination blocks Restore`, async () => {
		const state = await setup();
		state.open();
		if (editor === 'custom') state.open().dirty = true;
		else state.dirty = true;
		await state.restore();
		assert.deepEqual(state.writes, []);
		assert.deepEqual(state.reverts, []);
		assert.match(state.notices[0], /unsaved/);
	});
}

test('a target changed during confirmation is not overwritten', async () => {
	const state = await setup();
	state.disk = 'saved';
	state.confirm = () => { state.disk = 'newer version'; };
	await state.restore();
	assert.equal(state.disk, 'newer version');
	assert.deepEqual(state.writes, []);
	assert.deepEqual(state.reverts, []);
	assert.equal(state.notices.length, 1);
});

test('an editor opened and edited during confirmation blocks Restore', async () => {
	const state = await setup();
	state.disk = 'saved';
	state.confirm = () => { state.open().dirty = true; };
	await state.restore();
	assert.deepEqual(state.writes, []);
	assert.deepEqual(state.reverts, []);
	assert.match(state.notices[0], /unsaved/);
});

test('a same-size disk change during the final model lookup blocks Restore', async () => {
	const state = await setup();
	state.disk = 'saved';
	state.confirm = () => {
		state.lookup = () => {
			state.lookup = () => {};
			state.disk = 'newer';
			state.mtime++;
		};
	};
	await state.restore();
	assert.equal(state.disk, 'newer');
	assert.deepEqual(state.writes, []);
	assert.deepEqual(state.reverts, []);
	assert.match(state.notices[0], /changed/);
});

test('an edit during the write prevents a forced reload', async () => {
	const state = await setup();
	const model = state.open();
	state.write = () => { model.dirty = true; };
	await state.restore();
	assert.equal(state.disk, 'original');
	assert.deepEqual(state.reverts, []);
	assert.equal(state.notices.length, 1);
});

test('an unreadable destination blocks both the warning and Timeline restores', async () => {
	const state = await setup();
	state.error = new Error('offline');
	await state.restore();
	assert.deepEqual(state.writes, []);
	assert.deepEqual(state.reverts, []);
	assert.equal(await state.keep(), false);
	assert.equal(state.notices.length, 2);
});

test('Timeline can still restore a deleted file', async () => {
	const state = await setup();
	state.error = Object.assign(new Error('deleted'), { fileOperationResult: imports.FileOperationResult.FILE_NOT_FOUND });
	assert.equal(await state.keep(), true);
});
