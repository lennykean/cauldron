// The real backup page and recovery checks, with in-memory browser storage and scripted worker replies.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const body = readFileSync(new URL('../web/everything-body.html', import.meta.url), 'utf8');
registerHooks({
	load(url, context, next) {
		if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
		if (url.endsWith('/everything-body.html?raw')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(body)}` };
		return next(url, context);
	},
});

const about = { version: 1, made: '2026-12-25T00:00:00Z', bytes: 12 };
const restored = { type: 'replaced', localStorage: { theme: 'light' }, about };
const problem = { type: 'problem', text: 'Disk full.' };
let number = 0;

test('backup warns about the original key before download', () => {
	const choices = body.replace(/<!--.*?-->/gs, '').match(/<div id="choices".*?<\/div>/s)[0];
	assert.doesNotMatch(choices, /\bor\b[^<]*\bpassword\b/i);
	const download = choices.search(/<button\b[^>]*\sid="save"/);
	assert.notEqual(download, -1, 'Download backup button');
	const notice = choices.slice(0, download).match(/<p>([^<]*saved logins[^<]*)<\/p>/i)?.[1] ?? '';
	for (const term of [/variables/i, /protected Home/i, /\bkey\b/i, /original site/i, /browser profile/i]) {
		assert.match(notice, term);
	}
});

async function openPage(t, { waiting = false, inaccessible = false, query = async () => ({ held: [] }) } = {}) {
	t.mock.method(console, 'error', (message, error) => t.diagnostic(`${message}: ${error}`));
	const nodes = Object.fromEntries(Array.from(body.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>([^<]*)/g), ([tag, id, textContent]) => [id, {
		textContent,
		hidden: tag.includes(' hidden'), href: './', removeAttribute() {},
		toggleAttribute(name, on) { this[name] = on; },
	}]));
	const sent = [], navigation = [];
	const worker = { postMessage(message) { sent.push(message.type); this.last = message; } };
	const disk = {
		waiting, inaccessible,
		async getDirectoryHandle() { return this; },
		async getFileHandle(name) {
			if (this.inaccessible) throw new DOMException('Access denied', 'NotAllowedError');
			if (this.waiting && name === 'replacing') return {};
			throw new DOMException('', 'NotFoundError');
		},
		async removeEntry() { assert.ok(!this.waiting && !this.inaccessible, 'deleted staging'); },
	};
	const settings = new Map([['old', 'setting']]);
	const storage = {
		clear() { settings.clear(); },
		setItem(name, value) { settings.set(name, value); },
	};
	const globals = {
		window: {}, top: {}, addEventListener() {},
		document: { body: {}, getElementById: id => nodes[id] },
		Worker: class { constructor() { return worker; } },
		location: { protocol: 'https:', assign: href => navigation.push(href), reload: () => navigation.push('reload') },
		navigator: { locks: { request: async (...args) => args.at(-1)({}), query: () => query(worker) }, storage: { getDirectory: async () => disk } },
		localStorage: storage,
	};
	for (const [key, value] of Object.entries(globals)) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
	}
	await import(`../web/everything.ts?page=${++number}`);
	const reply = data => worker.onmessage({ data });
	function choose() {
		nodes.file.files = [{ name: 'backup.tar.gz' }];
		nodes.file.onchange();
	}
	async function replace() {
		choose();
		await reply({ type: 'read', about });
		assert.equal(nodes.question.hidden, false);
		await nodes.replace.onclick();
	}
	function recoveryOnly(label = 'Retry recovery') {
		assert.equal(nodes.state['data-bad'], true);
		assert.equal(nodes.progress.hidden, true);
		assert.equal(nodes.choices.hidden, true);
		assert.equal(nodes.question.hidden, true);
		assert.equal(nodes.back.hidden, true);
		assert.equal(nodes.retry.hidden, false);
		assert.equal(nodes.retry.textContent, label);
		assert.deepEqual(navigation, []);
	}
	return { nodes, worker, disk, storage, settings, sent, navigation, choose, replace, reply, recoveryOnly };
}

for (const includeImages of [false, true]) test('download passes the image choice ' + includeImages, async t => {
	const page = await openPage(t);
	page.nodes.images.checked = includeImages;
	page.nodes.save.onclick();
	assert.equal(page.worker.last.includeImages, includeImages);
});

test('restore explains the registry requirement before confirmation', async t => {
	const page = await openPage(t);
	page.choose();
	await page.reply({ type: 'read', about: { ...about, version: 2, downloads: 2 } });
	assert.match(page.nodes.state.textContent, /Format v2/);
	assert.match(page.nodes.state.textContent, /download 2 image layers/);
	assert.match(page.nodes.state.textContent, /static site.*turn on the bridge/);
	assert.match(page.nodes.state.textContent, /offline use.*full images/);
	assert.match(page.nodes.state.textContent, /reconnect to the internet, then reopen Cauldron or pull the image again/);
	assert.equal(page.nodes.replace.hidden, false);
	assert.deepEqual(page.sent, ['read']);
});

test('a full backup has no bridge or download requirement', async t => {
	const page = await openPage(t);
	page.choose();
	await page.reply({ type: 'read', about: { ...about, version: 2, downloads: 0 } });
	assert.doesNotMatch(page.nodes.state.textContent, /bridge|download/i);
	assert.equal(page.nodes.replace.hidden, false);
});

test('after replacement starts only the staged backup can be retried', async t => {
	const page = await openPage(t);
	await page.replace();
	page.disk.waiting = true;
	await page.reply(problem);
	page.recoveryOnly();
	assert.equal(page.nodes.state.textContent, problem.text);
	page.choose(); // Late file picker event.
	page.nodes.leave.onclick();
	assert.deepEqual(page.sent, ['read', 'replace']);
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['read', 'replace', 'replace']);
	assert.equal(page.nodes.progress.hidden, false);
	assert.equal(page.nodes.state['data-bad'], false);
	assert.match(body, /<progress [^>]*aria-labelledby="state"/);
	assert.match(body, /<button id="retry"[^>]*>Retry recovery<\/button>/);
});

test('before replacement starts the staged backup can still be cancelled', async t => {
	const page = await openPage(t);
	await page.replace();
	await page.reply(problem);
	assert.equal(page.nodes.question.hidden, false);
	assert.deepEqual([...page.settings], [['old', 'setting']]);
	page.nodes.leave.onclick();
	assert.equal(page.sent.at(-1), 'forget');
	await page.reply({ type: 'forgotten' });
	assert.equal(page.nodes.state.textContent, 'Restore cancelled');
	assert.equal(page.nodes.choices.hidden, false);
	assert.deepEqual(page.navigation, []);
});

for (const text of ['Backup files are missing or damaged.', 'Disk full.']) test(`fresh validation required after refusal: ${text}`, async t => {
	const page = await openPage(t);
	await page.replace();
	await page.reply({ type: 'problem', text });
	assert.equal(page.nodes.state.textContent, text);
	assert.equal(page.nodes.state['data-bad'], true);
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.leave.hidden, false);
	assert.equal(page.nodes.replace.hidden, true);
	await page.nodes.replace.onclick();
	assert.deepEqual(page.sent, ['read', 'replace']);
	page.nodes.leave.onclick();
	await page.reply({ type: 'forgotten' });
	assert.equal(page.nodes.choices.hidden, false);
	page.choose();
	assert.equal(page.nodes.replace.hidden, true);
	await page.reply({ type: 'read', about });
	assert.equal(page.nodes.replace.hidden, false);
	assert.match(page.nodes.state.textContent, /Restoring replaces Cauldron’s disk/);
	await page.nodes.replace.onclick();
	assert.deepEqual(page.sent, ['read', 'replace', 'forget', 'read', 'replace']);
});

test('a failed cancellation is reported', async t => {
	const page = await openPage(t);
	page.choose();
	await page.reply({ type: 'read', about });
	page.nodes.leave.onclick();
	await page.reply(problem);
	assert.equal(page.nodes.state['data-bad'], true);
	assert.equal(page.nodes.state.textContent, problem.text);
	assert.deepEqual(page.navigation, []);
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.replace.hidden, true);
	page.nodes.leave.onclick();
	assert.deepEqual(page.sent, ['read', 'forget', 'forget']);
});

test('a failed marker check after replacement never offers another backup', async t => {
	const page = await openPage(t);
	await page.replace();
	page.disk.inaccessible = true;
	await page.reply(problem);
	page.recoveryOnly('Reload');
});

test('an unreadable marker at startup blocks all actions except reload', async t => {
	const page = await openPage(t, { inaccessible: true });
	page.recoveryOnly('Reload');
	assert.deepEqual(page.sent, []);
});

for (const method of ['clear', 'setItem']) test(`a localStorage.${method} failure leaves recovery pending`, async t => {
	const page = await openPage(t, { waiting: true });
	const original = page.storage[method];
	page.storage[method] = () => { throw new DOMException('Full', 'QuotaExceededError'); };
	await page.reply(restored);
	page.recoveryOnly();
	assert.deepEqual(page.sent, ['replace']);
	page.storage[method] = original;
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['replace', 'finish']);
	assert.deepEqual([...page.settings], [['theme', 'light']]);
	assert.deepEqual(page.navigation, []);
	await page.reply({ type: 'forgotten' });
	assert.deepEqual(page.navigation, ['./']);
});

test('a failed final cleanup retries cleanup and only returns to Cauldron after acknowledgement', async t => {
	const page = await openPage(t, { waiting: true });
	await page.reply(restored);
	await page.reply({ type: 'progress', part: 1 });
	assert.deepEqual(page.navigation, []);
	page.disk.waiting = false; // The marker was removed before deleting the remaining metadata failed.
	await page.reply(problem);
	page.recoveryOnly();
	assert.equal(page.nodes.state.textContent, problem.text);
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['replace', 'finish', 'finish']);
	assert.deepEqual(page.navigation, []);
	await page.reply({ type: 'forgotten' });
	assert.deepEqual(page.navigation, ['./']);
});

for (const action of ['save', 'read']) test(`a worker failure during ${action} offers Reload`, async t => {
	const page = await openPage(t);
	if (action === 'save') page.nodes.save.onclick();
	else page.choose();
	assert.deepEqual(page.sent, [action]);
	await page.worker.onerror({ message: 'Worker stopped' });
	page.recoveryOnly('Reload');
	await page.nodes.retry.onclick();
	assert.deepEqual(page.navigation, ['reload']);
});

test('a failed worker during recovery cannot offer a new backup', async t => {
	const page = await openPage(t, { waiting: true });
	await page.worker.onerror({ message: 'Worker stopped' });
	page.recoveryOnly('Reload');
	await page.nodes.retry.onclick();
	assert.deepEqual(page.navigation, ['reload']);
});

for (const outcome of ['clear', 'busy', 'unavailable']) test(`worker failure survives a late editor check during automatic recovery (${outcome})`, async t => {
	const started = Promise.withResolvers();
	const checking = Promise.withResolvers();
	const loading = openPage(t, {
		waiting: true,
		query(worker) {
			started.resolve(worker);
			return checking.promise;
		},
	});
	const worker = await started.promise;
	worker.onerror({ message: 'Worker stopped' });
	if (outcome === 'unavailable') checking.reject(new Error('Locks unavailable'));
	else checking.resolve({ held: outcome === 'busy' ? [{ name: 'cauldron-editor-backup-view:cauldron:closing' }] : [] });
	const page = await loading;
	assert.deepEqual(page.sent, []);
	assert.deepEqual([...page.settings], [['old', 'setting']]);
	assert.equal(page.nodes.state.textContent, 'Backup worker failed.');
	page.recoveryOnly('Reload');
	await page.nodes.retry.onclick();
	assert.deepEqual(page.navigation, ['reload']);
});

test('worker failure survives a late restore marker check', async t => {
	const page = await openPage(t, { waiting: true });
	const checking = Promise.withResolvers();
	page.disk.getFileHandle = () => checking.promise;
	const pending = page.reply(problem);
	page.worker.onmessageerror({ message: 'Worker stopped' });
	checking.resolve({});
	await pending;
	assert.deepEqual(page.sent, ['replace']);
	assert.equal(page.nodes.state.textContent, 'Backup worker failed.');
	page.recoveryOnly('Reload');
});

test('a failed cleanup request cannot leave the progress bar running', async t => {
	const page = await openPage(t, { waiting: true });
	page.worker.postMessage = () => { throw new DOMException('Worker stopped', 'InvalidStateError'); };
	await page.reply(restored);
	page.recoveryOnly('Reload');
});

test('a stale read reply cannot re-enable Cancel after replacement', async t => {
	const page = await openPage(t, { waiting: true });
	await page.reply(restored);
	await page.reply({ type: 'read', about });
	assert.equal(page.nodes.question.hidden, true);
	assert.deepEqual(page.navigation, []);
	await page.reply({ type: 'forgotten' });
	assert.deepEqual(page.navigation, ['./']);
});

test('unreadable settings cannot produce a partial backup', async t => {
	const page = await openPage(t);
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); } });
	page.nodes.save.onclick();
	assert.deepEqual(page.sent, []);
	assert.equal(page.nodes.state['data-bad'], true);
	assert.equal(page.nodes.choices.hidden, false);
	assert.equal(page.nodes.progress.hidden, true);
});

test('only the local draft cleanup requests accompany confirmation', async t => {
	const page = await openPage(t);
	const name = 'cauldron-editor-cleanup:cauldron:receipt';
	page.storage[name] = 'old request';
	page.storage['cauldron-editor-cleanup:other:receipt'] = 'other disk';
	page.storage.theme = 'old theme';
	await page.replace();
	assert.deepEqual(page.worker.last, { type: 'replace', editorCleanups: { [name]: 'old request' } });
});

test('inaccessible cleanup requests before replacement keep Cancel and require a new read', async t => {
	const page = await openPage(t);
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); } });
	await page.replace();
	assert.deepEqual(page.sent, ['read']);
	assert.deepEqual([...page.settings], [['old', 'setting']]);
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.leave.hidden, false);
	assert.equal(page.nodes.back.hidden, false);
	assert.equal(page.nodes.retry.hidden, true);
	assert.equal(page.nodes.replace.hidden, true);
	await page.nodes.replace.onclick();
	page.nodes.leave.onclick();
	assert.deepEqual(page.sent, ['read', 'forget']);
	await page.reply({ type: 'forgotten' });
	assert.equal(page.nodes.choices.hidden, false);
});

test('inaccessible cleanup requests during recovery leave only Retry recovery', async t => {
	const page = await openPage(t, { waiting: true });
	await page.reply(problem);
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); } });
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['replace']);
	page.recoveryOnly();
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: page.storage });
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['replace', 'replace']);
});

test('another editor blocks replacement until the archive is checked and confirmed again', async t => {
	const page = await openPage(t);
	await page.replace();
	await page.reply({ type: 'editor-busy' });
	assert.equal(page.nodes.state.textContent, 'Close other Cauldron editor tabs.');
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.leave.hidden, false);
	assert.equal(page.nodes.replace.hidden, true);
	assert.equal(page.nodes.retry.hidden, false);
	assert.equal(page.nodes.retry.textContent, 'Check backup');
	await page.nodes.retry.onclick();
	assert.deepEqual(page.sent, ['read', 'replace', 'read']);
	assert.equal(page.worker.last.file.name, 'backup.tar.gz');
	await page.reply({ type: 'read', about });
	assert.equal(page.nodes.replace.hidden, false);
	assert.match(page.nodes.state.textContent, /Restoring replaces Cauldron’s disk/);
	await page.nodes.replace.onclick();
	assert.deepEqual(page.sent, ['read', 'replace', 'read', 'replace']);
});

test('a closing editor can leave its last cleanup request before replacement', async t => {
	const page = await openPage(t);
	const checking = Promise.withResolvers();
	navigator.locks.query = () => checking.promise;
	page.choose();
	await page.reply({ type: 'read', about });
	const result = page.nodes.replace.onclick();
	const name = 'cauldron-editor-cleanup:cauldron:last';
	page.storage[name] = 'discarded on close';
	checking.resolve({ held: [] });
	await result;
	assert.deepEqual(page.worker.last, { type: 'replace', editorCleanups: { [name]: 'discarded on close' } });
});

test('a mounted editor blocks even reading the cleanup requests until it closes', async t => {
	const page = await openPage(t);
	navigator.locks.query = async () => ({ held: [{ name: 'cauldron-editor-backup-view:cauldron:closing' }] });
	let reads = 0;
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { reads++; return page.storage; } });
	await page.replace();
	assert.equal(reads, 0);
	assert.deepEqual(page.sent, ['read']);
	assert.equal(page.nodes.state.textContent, 'Close other Cauldron editor tabs.');
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.retry.textContent, 'Check backup');
	await page.nodes.retry.onclick();
	await page.reply({ type: 'read', about });
	navigator.locks.query = async () => ({ held: [] });
	page.storage['cauldron-editor-cleanup:cauldron:last'] = 'on close';
	await page.nodes.replace.onclick();
	assert.deepEqual(page.sent, ['read', 'read', 'replace']);
	assert.deepEqual(page.worker.last.editorCleanups, { 'cauldron-editor-cleanup:cauldron:last': 'on close' });
});

test('failed editor lock checks leave the unconfirmed restore cancellable', async t => {
	const page = await openPage(t);
	navigator.locks.query = async () => { throw new Error('Unavailable'); };
	await page.replace();
	assert.deepEqual(page.sent, ['read']);
	assert.equal(page.nodes.state.textContent, 'Editor status unavailable.');
	assert.equal(page.nodes.question.hidden, false);
	assert.equal(page.nodes.replace.hidden, true);
	page.nodes.leave.onclick();
	assert.deepEqual(page.sent, ['read', 'forget']);
});
