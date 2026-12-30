// Real save worker and download stream, with a disposable file and the browser events supplied here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { passDownloads } from '../web/everything-stream.ts';

globalThis.onmessage = null;
globalThis.indexedDB = { databases: async () => [] };
await import('../web/everything-worker.ts');

async function save(note, localStorage = {}) {
	const folder = {
		async getFileHandle(name) {
			assert.equal(name, 'deleted');
			throw new DOMException('', 'NotFoundError');
		},
		async *entries() {
			yield ['note', { kind: 'file', getFile: async () => note }];
		},
	};
	const root = { async getFileHandle() { throw new DOMException('', 'NotFoundError'); }, async getDirectoryHandle(name) {
		assert.equal(name, 'cauldron');
		return folder;
	} };
	Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } });
	const replies = [];
	globalThis.postMessage = (message, options) => replies.push(structuredClone(message, options));
	await globalThis.onmessage({ data: { type: 'save', localStorage } });
	assert.deepEqual(replies.map(reply => reply.type), ['stream']);
	return replies[0].stream;
}

function service() {
	const events = {};
	passDownloads({ addEventListener(type, action) { events[type] = action; } });
	return (stream, reportErrors = true) => {
		const messages = [];
		const address = 'https://offline.invalid/' + crypto.randomUUID();
		const data = structuredClone({ name: 'backup.tar.gz', address, stream, ...(reportErrors && { reportErrors }) }, { transfer: [stream] });
		events.message({ data, ports: [{ postMessage: message => messages.push(message) }] });
		assert.deepEqual(messages, ['ready']);
		let response;
		events.fetch({ request: { url: address }, respondWith: value => { response = value; } });
		return { response, messages };
	};
}

const unreadable = () => Object.assign(new File(['body'], 'note'), {
	async arrayBuffer() { throw new DOMException('The file changed', 'NotReadableError'); },
});

test('portable settings exclude temporary editor cleanup records', async () => {
	const stream = await save(new File(['body'], 'note'), { theme: 'dark', 'cauldron-editor-cleanup:cauldron:test': 'private-slot' });
	const archive = gunzipSync(await new Response(stream).arrayBuffer());
	assert.ok(archive.includes(Buffer.from('{"theme":"dark"}')));
	assert.equal(archive.includes(Buffer.from('private-slot')), false);
});

test('a failed save tells the page which file was unreadable and the next save works', async () => {
	const download = service();
	const failed = download(await save(unreadable()));
	await assert.rejects(failed.response.arrayBuffer(), /files\/note cannot be read/);
	assert.deepEqual(failed.messages, ['ready', { type: 'problem', text: 'files/note cannot be read' }]);

	const retry = download(await save(new File(['body'], 'note')));
	const contents = gunzipSync(await retry.response.arrayBuffer());
	assert.ok(contents.includes(Buffer.from('files/note\0')));
	assert.ok(contents.includes(Buffer.from('body')));
	assert.deepEqual(retry.messages, ['ready', 'done']);
});

test('an interruption after the file starts fails both the download and the page', async () => {
	const note = Object.assign(new File([new Uint8Array(2 << 20)], 'note'), {
		stream: () => new ReadableStream({
			start(controller) { controller.enqueue(new Uint8Array(512 << 10)); },
			pull() { throw new DOMException('The selected file changed', 'NotReadableError'); },
		}),
	});
	const { response, messages } = service()(await save(note));
	await assert.rejects(response.arrayBuffer(), /The selected file changed/);
	assert.deepEqual(messages, ['ready', { type: 'problem', text: 'The selected file changed' }]);
});

test('a page open before the update cannot mistake a failed download for a success', async () => {
	const { response, messages } = service()(await save(unreadable()), false);
	await assert.rejects(response.arrayBuffer(), /files\/note cannot be read/);
	assert.deepEqual(messages, ['ready', 'cancelled']);
});

test('cancelling a pending read reaches the source and gives the page one final answer', async () => {
	const started = Promise.withResolvers();
	const cancelled = Promise.withResolvers();
	const stream = new ReadableStream({
		pull() { started.resolve(); },
		cancel(reason) { cancelled.resolve(reason); },
	}, { highWaterMark: 0 });
	const { response, messages } = service()(stream);
	const reader = response.body.getReader();
	const pending = reader.read();
	await started.promise;
	await reader.cancel('stopped by the reader');
	assert.equal((await pending).done, true);
	assert.equal(await cancelled.promise, 'stopped by the reader');
	assert.deepEqual(messages, ['ready', 'cancelled']);
});

test('a new page learns of a failed read even with a service worker from before the update', async () => {
	const { offerDownload } = await import('../web/everything-stream.ts');
	const messages = [];
	const failed = Promise.withResolvers();
	const body = Promise.withResolvers();
	const previous = {
		postMessage(data, [port]) {
			// Old workers sent ready and done, but only the response body knew about errors.
			const { stream } = structuredClone(data, { transfer: [data.stream] });
			port.postMessage('ready');
			new Response(stream).arrayBuffer().then(body.resolve, body.reject);
		},
	};
	const stream = await save(unreadable());
	offerDownload(previous, { address: 'https://offline.invalid/', name: 'test.tar.gz', stream }, message => {
		messages.push(message);
		if (message !== 'ready') failed.resolve();
	});
	await Promise.all([assert.rejects(body.promise, /files\/note cannot be read/), failed.promise]);
	assert.deepEqual(messages, ['ready', { type: 'problem', text: 'files/note cannot be read' }]);
});
