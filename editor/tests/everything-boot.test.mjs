// Real editor entrypoints and WindowEngine with Node Web Locks. The DOM, OPFS, SharedWorker,
// workbench and machine are stand-ins. A machine start here means constructing its controller.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { ENGINE } from '../web/everything-coming.ts';

const mocks = new Map([
	['../../core/web/cauldron.ts', 'export const Cauldron = {};'],
	['../../core/web/presence.ts', 'export const appear = undefined;'],
	['../../preview/host.ts', 'export const PreviewHost = undefined;'],
	['./windows.ts?worker&url', "export default './windows.js'"],
	['./suspend-controller.ts', 'export class SuspendController { constructor() { globalThis.boot.start(); } }'],
	['../../extension/container-tools/page.ts', 'export const openContainerEditor = undefined;'],
	['../../extension/logins/src/index.ts', 'export const OpenQuestions = undefined, showLoginQuestions = undefined;'],
	['../../extension/container-tools/place.ts', "export const enterPlace = undefined, findPlace = undefined, withLogin = undefined, wantedIn = () => ({ project: 'demo' });"],
	['@cauldron/shared', 'export const isAddress = () => false;'],
	['./keep-data.ts', 'export const wasDeleted = async () => false, askToKeepData = async () => {}, roomOnDisk = undefined, wasDeletedByPerson = undefined;'],
	['./tab.ts', 'export const hasMountedHome = () => false, tabAround = () => undefined, takeFiles = () => {}, newTab = () => ({ begin() {} });'],
	['../../engine.ts', "export const FOLDER = 'cauldron', openEngine = undefined;"],
	['../../lifecycle-client.ts', 'export const attachExtensionLifecycleOverlay = () => {}, requestSuspend = undefined, subscribeLifecycleState = undefined;'],
	['../../proxy.ts', 'export const loadProxy = async () => undefined, saveProxy = undefined, watchProxy = () => {};'],
]);
const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === '@cauldron/api-client') return next(new URL('../../extension/api-client/src/index.ts', import.meta.url).href, context);
		const source = mocks.get(specifier) ?? (specifier.endsWith('/page.ts') ? "export const openEditorPage = () => globalThis.boot.show('editor');"
			: specifier.endsWith('.css') ? '' : undefined);
		if (source !== undefined) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
		return next(specifier, context);
	},
});
const { WindowEngine } = await import('../web/engine.ts');

function browser(t) {
	const next = Promise.withResolvers();
	const state = {
		starts: 0, removed: 0, reloads: 0, navigations: [],
		show: next.resolve, shown: next.promise,
		start() { this.starts++; this.show('engine'); },
	};
	const document = {
		querySelector: () => null, getElementById: () => null,
		createElement(tag) {
			return {
				tag, ownerDocument: document, nodeType: 1, inert: false, classes: new Set(),
				get classList() { return { add: name => this.classes.add(name), remove: name => this.classes.delete(name), contains: name => this.classes.has(name) }; },
				setAttribute() {}, addEventListener() {}, append(...children) { this.children = children; },
				focus() { document.activeElement = this; }, contains() { return false; },
				close() { this.open = false; },
				remove() { document.documentElement.children = document.documentElement.children.filter(element => element !== this); },
				showModal() {
					this.open = true;
					if (this.id !== 'restore-problem') return;
					state.dialog = this;
					this.children.at(-1).focus();
					state.show('error');
				},
			};
		},
		documentElement: {
			children: [], dataset: {}, style: { removeProperty() {} },
			append(child) { child.isConnected = true; this.children.push(child); this.observe?.(); },
		},
	};
	document.body = document.createElement('body');
	document.documentElement.append(document.body);
	const location = Object.assign(new URL('https://example.invalid/cauldron/?project=demo'), {
		replace(url) { state.navigations.push(url); state.show(new URL(url, location).href); }, reload: () => state.reloads++,
	});
	const page = { document, location };
	Object.assign(globalThis, {
		document, location, window: page, top: page, boot: state, addEventListener() {},
		SharedWorker: class { port = { postMessage() {} }; },
		MutationObserver: class {
			constructor(callback) { this.callback = callback; }
			observe(target, options) { if (options.childList) target.observe = this.callback; }
			disconnect() { if (document.documentElement.observe === this.callback) delete document.documentElement.observe; }
		},
	});
	Object.defineProperty(navigator, 'storage', { configurable: true, value: {
		getDirectory: async () => ({
			getDirectoryHandle: async () => ({
				async getFileHandle() {
					if (state.failure) throw state.failure;
					if (!state.replacing) throw new DOMException('absent', 'NotFoundError');
					return {};
				},
			}),
			async removeEntry() { state.removed++; },
		}),
	} });
	const errors = t.mock.method(console, 'error', () => {});
	state.errors = errors.mock;
	// A tab releases all of its lifetime locks on close.
	const release = Promise.withResolvers();
	const request = navigator.locks.request.bind(navigator.locks);
	const requests = [];
	t.mock.method(navigator.locks, 'request', (...args) => {
		if (args.length > 2) return request(...args);
		const callback = args.pop();
		const result = request(...args, lock => Promise.race([callback(lock), release.promise]));
		requests.push(result);
		return result;
	});
	t.after(async () => {
		release.resolve();
		await Promise.all(requests);
		for (const key of ['document', 'location', 'window', 'top', 'boot', 'SharedWorker', 'addEventListener', 'MutationObserver']) Reflect.deleteProperty(globalThis, key);
		Reflect.deleteProperty(navigator, 'storage');
	});
	return state;
}

function checkRetry(state) {
	assert.equal(state.starts, 0);
	assert.equal(state.removed, 0);
	assert.ok(state.errors.calls.some(({ arguments: args }) => args.includes(state.failure)));
	const [message, button] = state.dialog.children;
	assert.equal(message.textContent, 'Restore status unavailable.');
	assert.equal(button.textContent, 'Try Again');
	button.onclick();
	assert.equal(state.reloads, 1);
}

for (const [name, path] of [['page', '../web/main.ts'], ['add-on', '../../extension/panel/src/entrypoints/editor/main.ts']]) {
	test(name + ' boot blocks an unreadable restore marker and offers retry', async t => {
		const state = browser(t);
		state.failure = new DOMException('busy', 'UnknownError');
		assert.equal(await Promise.race([import(path), state.shown]), 'error');
		checkRetry(state);
		const retry = Promise.withResolvers();
		state.show = retry.resolve;
		state.failure = undefined;
		await import(path + '?retry');
		assert.equal(await retry.promise, 'editor');
	});

	test(name + ' boot sends an interrupted restore to the backup page', async t => {
		const state = browser(t);
		state.replacing = true;
		assert.equal(await Promise.race([import(path + '?pending'), state.shown]), 'https://example.invalid/cauldron/everything.html');
		assert.equal(state.removed, 0);
	});
}

for (const outcome of ['interrupted', 'unreadable', 'completed']) {
	test('the elected owner checks restore status after obtaining the engine lock (' + outcome + ')', async t => {
		const state = browser(t);
		let owner;
		await navigator.locks.request(ENGINE, async () => {
			owner = new WindowEngine({ parts: 'machine', folder: 'cauldron' }, {});
			assert.ok((await navigator.locks.query()).pending.some(lock => lock.name === ENGINE));
			if (outcome === 'interrupted') state.replacing = true;
			if (outcome === 'unreadable') state.failure = new DOMException('busy', 'UnknownError');
		});
		const shown = await state.shown;
		assert.equal(owner.isHere, outcome === 'completed');
		assert.equal(state.starts, outcome === 'completed' ? 1 : 0);
		if (outcome === 'interrupted') assert.equal(shown, 'https://example.invalid/cauldron/everything.html');
		if (outcome === 'unreadable') checkRetry(state);
	});
}

test('another engine folder does not inspect the cauldron backup', async t => {
	const state = browser(t);
	state.replacing = true;
	const owner = new WindowEngine({ parts: 'machine', folder: 'another' }, {});
	assert.equal(await state.shown, 'engine');
	assert.equal(owner.isHere, true);
});

for (const [phase, pending] of [['suspended', false], ['suspended', true], ['running', true]]) {
	test(phase + ' handoff retains one usable action after ' + (pending ? 'cancelled navigation' : 'a failed marker check'), async t => {
		const state = browser(t);
		const { openEditorPage } = await import('../web/page.ts?handoff');
		let owner, events;
		await navigator.locks.request(ENGINE, async () => {
			await openEditorPage({
				windowSuspend: true,
				openEngine(handlers) {
					events = handlers;
					return owner = new WindowEngine({ parts: 'machine', folder: 'cauldron' }, handlers);
				},
			});
			events.onState({ phase, actionId: 'old' });
			assert.equal(document.documentElement.dataset.cauldronSuspended, phase === 'suspended' ? 'true' : undefined);
			if (pending) state.replacing = true;
			else state.failure = new DOMException('busy', 'UnknownError');
		});
		await state.shown;
		assert.equal(owner.isHere, false);
		// A late state message from the departing controller must not cover recovery again.
		events.onState({ phase: 'suspended', actionId: 'old' });
		const dialogs = document.documentElement.children.filter(child => child.open);
		assert.equal(dialogs.length, 1);
		const [dialog] = dialogs;
		assert.equal(dialog.id, 'restore-problem');
		assert.equal(dialog.inert, false);
		assert.equal(dialog.classList.contains('cauldron-suspended-obscured'), false);
		const button = dialog.children.at(-1);
		assert.equal(document.activeElement, button);
		if (pending) {
			assert.equal(button.textContent, 'Continue Restore');
			assert.equal(state.navigations.length, 1);
			button.onclick();
			assert.deepEqual(state.navigations, Array(2).fill('https://example.invalid/cauldron/everything.html'));
		} else checkRetry(state);
	});
}

test.after(() => hooks.deregister());
