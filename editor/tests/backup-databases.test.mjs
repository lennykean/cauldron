// Node has no IndexedDB. These fixtures need equality and DataError for invalid keys, not browser sort order.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validDatabases } from '../web/databases.ts';

function fixtureKey(value) {
	if (typeof value === 'string' || typeof value === 'number') return value;
	if (Array.isArray(value)) return value.map(fixtureKey);
	if (value instanceof Date) return { date: value.valueOf() };
	if (value instanceof ArrayBuffer || value instanceof Uint8Array) return { bytes: [...new Uint8Array(value)] };
	throw new DOMException('Invalid key', 'DataError');
}

globalThis.indexedDB = {
	cmp(a, b) {
		const left = JSON.stringify(fixtureKey(a));
		const right = JSON.stringify(fixtureKey(b));
		return left < right ? -1 : left > right ? 1 : 0;
	},
};

const store = { name: 'notes', keyPath: null, autoIncrement: false, indexes: [], entries: [] };
const index = { name: 'owner', keyPath: 'owner', unique: true, multiEntry: false };
const valid = changes => validDatabases([{ name: 'editor', version: 1, stores: [{ ...store, ...changes }] }]);
const bytes = { $type: 'bytes', value: 'AQI=' };
const buffer = { $type: 'buffer', value: 'AQI=' };
const date = { $type: 'date', value: 100 };

for (const [what, changes] of Object.entries({
	'missing inline key': { keyPath: 'id', entries: [[1, {}]] },
	'missing generated key': { keyPath: 'id', autoIncrement: true, entries: [[1, {}]] },
	'mismatched inline key': { keyPath: 'id', entries: [[1, { id: 2 }]] },
	'missing part of compound key': { keyPath: ['meta.id', 'date'], entries: [[[1, date], { meta: {}, date }]] },
	'mismatched key for whole value': { keyPath: '', entries: [['one', 'two']] },
	'duplicate primary key': { entries: [['a', 'first'], ['b', 'other'], ['a', 'last']] },
	'duplicate binary key': { entries: [[bytes, 'first'], [buffer, 'last']] },
	'duplicate unique index': { indexes: [index], entries: [[1, { owner: 'a' }], [2, { owner: 'a' }]] },
	'duplicate compound index': {
		indexes: [{ ...index, keyPath: ['item.owner', 'when'] }],
		entries: [[1, { item: { owner: 'a' }, when: date }], [2, { item: { owner: 'a' }, when: date }]],
	},
	'duplicate across multi-entry arrays': {
		indexes: [{ ...index, multiEntry: true }], entries: [[1, { owner: ['a', 'b'] }], [2, { owner: ['b', 'c'] }]],
	},
})) test('reject ' + what + ' before replacing local data', () => assert.equal(valid(changes), false));

test('valid inline keys match the saved key after decoding', () => {
	assert.ok(valid({ keyPath: ['meta.id', 'date'], entries: [[[buffer, date], { meta: { id: bytes }, date }]] }));
	assert.ok(valid({ keyPath: 'id', autoIncrement: true, entries: [[7, { id: 7 }]] }));
	assert.ok(valid({ keyPath: '', entries: [[7, 7]] }));
	assert.ok(valid({ keyPath: 'title.length', entries: [[3, { title: 'cat' }]] }));
});

test('indexes allow repeated keys in one multi-entry row, absent or invalid keys, and non-unique values', () => {
	assert.ok(valid({
		indexes: [{ ...index, multiEntry: true }],
		entries: [[1, { owner: ['a', 'a', false] }], [2, {}], [3, { owner: false }], [4, { owner: 'b' }]],
	}));
	assert.ok(valid({ indexes: [{ ...index, unique: false }], entries: [[1, { owner: 'a' }], [2, { owner: 'a' }]] }));
});
