// Exercise export and restore without opening a browser. Model just the IndexedDB requests below.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDatabaseTargets, readDatabases, validDatabases, writeDatabases } from '../web/databases.ts';

globalThis.onmessage = null;
await import('../web/everything-worker.ts');

const store = { name: 'notes', keyPath: null, autoIncrement: false, indexes: [], entries: [] };
const legacy = { name: 'editor', version: 3, stores: [store] };
const empty = { ...legacy, empty: true };

function request(result, upgrade = false) {
	const request = { result };
	queueMicrotask(() => {
		if (upgrade) request.onupgradeneeded();
		request.onsuccess();
	});
	return request;
}

function fixture(records) {
	const changes = [];
	globalThis.indexedDB = {
		cmp: (a, b) => a.localeCompare(b),
		databases: async () => [{ name: 'editor' }],
		deleteDatabase(name) {
			changes.push(['delete', name]);
			return request();
		},
		open(name, version) {
			if (version) changes.push(['create', name, version]);
			return request({
				version: 3, objectStoreNames: ['notes'], close() {},
				createObjectStore(name, options) { changes.push(['store', name, options]); },
				transaction: () => ({ objectStore: () => ({
					keyPath: null, autoIncrement: false, indexNames: [],
					getAllKeys: () => request(records.map((_, i) => String(i))),
					getAll: () => request(records),
					openCursor() {
						const cursor = {};
						let i = 0;
						const next = () => queueMicrotask(() => {
							cursor.result = i < records.length ? { value: records[i++], continue: next } : null;
							cursor.onsuccess();
						});
						next();
						return cursor;
					},
				}) }),
			}, !!version);
		},
	};
	return changes;
}

test('export marks only databases with no records before filtering', async () => {
	fixture([]);
	assert.deepEqual(await readDatabases(), [empty]);
	fixture([new Blob()]);
	assert.deepEqual(await readDatabases(), [legacy]);
	fixture([new Blob(), 'portable']);
	const [mixed] = await readDatabases();
	assert.equal(mixed.empty, undefined);
	assert.deepEqual(mixed.stores[0].entries, [['1', 'portable']]);
});

test('an intentionally empty database replaces local data and restores the stored schema', async () => {
	const changes = fixture(['old']);
	assert.equal(validDatabases([empty]), true);
	await checkDatabaseTargets([empty]);
	await writeDatabases([empty]);
	assert.deepEqual(changes, [
		['delete', 'editor'], ['create', 'editor', 3], ['store', 'notes', { keyPath: null, autoIncrement: false }],
	]);
});

test('legacy empty databases and filtered nonportable records leave the destination intact', async () => {
	const changes = fixture([new Blob()]);
	await checkDatabaseTargets([legacy]);
	await writeDatabases([legacy]);
	assert.deepEqual(changes, []);
});

test('empty metadata cannot contradict the stored records', () => {
	assert.equal(validDatabases([{ ...legacy, empty: 'true' }]), false);
	globalThis.indexedDB = { cmp: () => 0 };
	assert.equal(validDatabases([{ ...empty, stores: [{ ...store, entries: [['k', 'v']] }] }]), false);
});

for (const kind of ['empty', 'mixed']) test(`confirmation checks the ${kind} backup for local-only records before writing a replacement marker`, async () => {
	const changes = fixture(kind === 'empty' ? ['old', new Blob()] : [new Blob(), 'portable']);
	const files = {
		'about.json': { version: 1, made: '2026-12-25T00:00:00.000Z', files: 0, bytes: 0 },
		'databases.json': kind === 'empty' ? [empty] : await readDatabases(),
		'local-storage.json': {},
	};
	const coming = {
		async getFileHandle(name, { create } = {}) {
			if (create) changes.push(['marker', name]);
			if (!Object.hasOwn(files, name)) throw new DOMException(name, 'NotFoundError');
			return { getFile: async () => new File([JSON.stringify(files[name])], name) };
		},
	};
	const root = { getDirectoryHandle: async () => coming };
	Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } });
	const replies = [];
	globalThis.postMessage = message => replies.push(message);
	await globalThis.onmessage({ data: { type: 'replace' } });
	assert.deepEqual(changes, []);
	assert.deepEqual(replies, [{ type: 'problem', text: 'Restore would delete local-only database records.' }]);
});
