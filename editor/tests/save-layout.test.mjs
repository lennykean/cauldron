// Workbench services are stand-ins. Keep the quick reload and close intervals from the browser checks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

const read = name => readFileSync(new URL('../overlay/src/vs/code/browser/chromeExtension/' + name + '.ts', import.meta.url), 'utf8');
const Parts = { PANEL_PART: 'workbench.parts.panel' };
const EditorCloseContext = { UNKNOWN: 0, REPLACE: 1, MOVE: 2, UNPIN: 3, SWITCH: 4 };

class Disposable {
	items = [];
	_register(item) { this.items.push(item); return item; }
	dispose() { for (const item of this.items.splice(0)) item.dispose(); }
}

class RunOnceScheduler {
	constructor(run, delay) { this.run = run; this.delay = delay; }
	schedule() { clearTimeout(this.timer); this.timer = setTimeout(this.run, this.delay); }
	dispose() { clearTimeout(this.timer); }
}

function event() {
	const listeners = new Set();
	return Object.assign(fn => {
		listeners.add(fn);
		return { dispose: () => listeners.delete(fn) };
	}, { fire: e => listeners.forEach(fn => fn(e)) });
}

function open(t, disk, focused = true) {
	const resources = new Disposable();
	t.after(() => resources.dispose());
	const state = structuredClone(disk);
	const layout = {
		isVisible: part => part === Parts.PANEL_PART && state.panel,
		isRestored: () => layout.restored, restored: true, onDidChangePartVisibility: event(),
	};
	const editors = { onDidCloseEditor: event(), onDidEditorsChange: event() };
	const host = { hasFocus: focused };
	const lifecycle = { willShutdown: false };
	const writes = [];
	const errors = [];
	const storage = {
		async flush(...args) {
			assert.deepEqual(args, [], 'ordinary workbench save');
			const grid = structuredClone(state);
			writes.push(grid);
			// VS Code collects state now and batches database writes over 100 ms.
			setTimeout(() => Object.assign(disk, grid), 100);
		},
	};
	const services = {
		Disposable, RunOnceScheduler, Parts, EditorCloseContext, WorkbenchPhase: { BlockRestore: 2 },
		onUnexpectedError: error => errors.push(error),
		registerWorkbenchContribution2(id, Contribution, phase) {
			assert.equal(phase, services.WorkbenchPhase.BlockRestore);
			resources._register(new Contribution(layout, editors, host, lifecycle, storage));
		},
	};
	if (read('workbench').includes("import './save-layout.js'")) {
		const source = read('save-layout').replace(/^import .*$/gm, '').replace(/@I\w+ /g, '');
		new Function(...Object.keys(services), stripTypeScriptTypes(source, { mode: 'transform' }))(...Object.values(services));
	}
	return {
		layout, host, lifecycle, editors, writes, errors, storage, resources,
		show(visible) {
			state.panel = visible;
			layout.onDidChangePartVisibility.fire({ partId: Parts.PANEL_PART, visible });
		},
		close(name) {
			state.tabs = state.tabs.filter(tab => tab !== name);
			editors.onDidCloseEditor.fire({ context: EditorCloseContext.UNKNOWN });
		},
	};
}

test('the active window keeps the panel on a reload 1.5 s after New Terminal', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const disk = { panel: false, tabs: ['one'] };
	const sibling = open(t, disk, false);
	const active = open(t, disk);
	active.show(true);
	t.mock.timers.tick(0);
	sibling.show(true);
	t.mock.timers.tick(0);
	sibling.show(false);
	sibling.close('one');
	t.mock.timers.tick(1500);
	assert.deepEqual(disk, { panel: true, tabs: ['one'] });
	assert.deepEqual(sibling.writes, []);
	active.show(false);
	t.mock.timers.tick(0);
	t.mock.timers.tick(1500);
	assert.equal(disk.panel, false);
	assert.equal(active.writes.length, 2);
});

test('Revert and Close removes the tab before a browser close 900 ms later', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const disk = { panel: false, tabs: ['save.txt', 'revert.txt'] };
	const active = open(t, disk);
	active.close('revert.txt');
	t.mock.timers.tick(0);
	t.mock.timers.tick(900);
	assert.deepEqual(disk.tabs, ['save.txt']);
	assert.deepEqual(active.errors, []);
});

test('one save collects the final layout after closing several tabs and opening the panel', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const active = open(t, { panel: false, tabs: ['one', 'two'] });
	active.close('one');
	active.close('two');
	active.show(true);
	t.mock.timers.tick(0);
	assert.deepEqual(active.writes, [{ panel: true, tabs: [] }]);
});

test('typing, tab replacement, other parts and unchanged panel visibility do not save', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const active = open(t, { panel: false, tabs: ['one'] });
	for (const context of Object.values(EditorCloseContext).slice(1)) active.editors.onDidCloseEditor.fire({ context });
	active.editors.onDidEditorsChange.fire({ event: { kind: 'dirty' } });
	active.layout.onDidChangePartVisibility.fire({ partId: 'sidebar', visible: true });
	active.show(false);
	t.mock.timers.tick(0);
	active.show(true);
	active.show(false);
	t.mock.timers.tick(1500);
	assert.deepEqual(active.writes, []);
});

test('skip restoration, focus loss and shutdown, even with a pending save', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const active = open(t, { panel: false, tabs: ['one', 'two'] });
	active.layout.restored = false;
	active.show(true);
	active.close('one');
	active.layout.restored = true;
	t.mock.timers.tick(0);
	active.close('two');
	active.host.hasFocus = false;
	t.mock.timers.tick(0);
	active.host.hasFocus = true;
	active.show(false);
	active.lifecycle.willShutdown = true;
	t.mock.timers.tick(0);
	active.show(true);
	t.mock.timers.tick(1500);
	assert.deepEqual(active.writes, []);
});

test('disposing a window cancels the queued save and removes both listeners', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const active = open(t, { panel: false, tabs: ['one'] });
	active.show(true);
	active.resources.dispose();
	t.mock.timers.tick(0);
	active.show(false);
	active.close('one');
	t.mock.timers.tick(900);
	assert.deepEqual(active.writes, []);
});

test('a rejected save is reported and the next change can still save', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const active = open(t, { panel: false, tabs: ['one'] });
	const error = new Error('Storage unavailable');
	const flush = active.storage.flush;
	active.storage.flush = async () => { throw error; };
	active.close('one');
	t.mock.timers.tick(0);
	await Promise.resolve();
	assert.deepEqual(active.errors, [error]);
	active.storage.flush = flush;
	active.show(true);
	t.mock.timers.tick(0);
	assert.deepEqual(active.writes, [{ panel: true, tabs: [] }]);
});
