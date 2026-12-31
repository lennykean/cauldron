// Exercise the overlay with inert workbench services. No terminal or application is started.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

const source = readFileSync(new URL('../overlay/src/vs/code/browser/chromeExtension/agents.ts', import.meta.url), 'utf8')
	.replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/@I\w+ /g, '');
const overlay = stripTypeScriptTypes(source, { mode: 'transform' }) + '\nreturn { AgentsView, Row, Terminals };';

function load(services) {
	return new Function(...Object.keys(services), overlay)(...Object.values(services));
}

const terminal = { id: 'terminal', name: 'Terminal', icon: 'terminal' };
const custom = { id: 'custom', name: 'Another Command…', icon: 'terminal', askForCommand: true };
const saved = { id: 'saved-1', name: 'Local', icon: 'terminal' };
const existing = { id: 1, agent: 'Old', project: 'shop', state: 'working', isHere: true };
const KeyCode = { DownArrow: 1, UpArrow: 2, Enter: 3, Space: 4, Delete: 5, Backspace: 6, Tab: 7 };
const KeyMod = { CtrlCmd: 256 };

class Store {
	all = [];
	add(item) { this.all.push(item); return item; }
	clear() { for (const item of this.all.splice(0)) item.dispose(); }
	dispose() { this.isDisposed = true; this.clear(); }
}

function signal() {
	const listeners = new Set();
	return Object.assign(fn => {
		listeners.add(fn);
		return { dispose: () => listeners.delete(fn) };
	}, { fire: () => listeners.forEach(fn => fn()) });
}

function promptStorage() {
	const entries = new Map();
	return {
		entries,
		getItem: key => entries.get(key) ?? null,
		setItem: (key, value) => entries.set(key, value),
		removeItem: key => entries.delete(key),
	};
}

function setup(sessions = [existing], isMacintosh = false, localStorage = promptStorage()) {
	const calls = [], errors = [], sent = [], inputs = [];
	let active;
	const element = (_, attrs) => ({
		dataset: { kind: attrs?.['data-kind'] }, classList: { toggle() {} }, children: [],
		focus() { active = this; }, querySelector() { return this.children[0]; },
		setAttribute(key, value) { this[key] = value; },
		append(child) { this.children.push(child); child.parentElement = this; },
		remove() { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); },
		get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1]; },
		get previousElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) - 1]; },
	});
	const { AgentsView, Row, Terminals } = load({
		mainWindow: { localStorage }, generateUuid: () => crypto.randomUUID(), promiseWithResolvers: () => Promise.withResolvers(),
		ViewPane: class { focus() {} }, Disposable: class {}, DisposableStore: Store,
		ITerminalService: {}, ITerminalInstanceService: {}, TitleEventSource: {}, TerminalLocation: {},
		Emitter: class { fire() {} }, registerWorkbenchContribution2() {}, WorkbenchPhase: {},
		KeyCode, KeyMod, isMacintosh, EventType: { KEY_DOWN: 'keydown' },
		StandardKeyboardEvent: class { constructor(event) { Object.assign(this, event, { browserEvent: event }); } },
		ThemeIcon: { asCSSSelector: () => '', fromId: id => id, asClassName: icon => icon }, Codicon: { check: 'check' },
		$: element, append(parent, child) { parent.append(child); return child; },
		addDisposableListener(target, type, fn) { target[type] = fn; return { dispose() { delete target[type]; } }; },
		clearNode(node) { if (node.children.includes(active)) active = undefined; node.children = []; },
		getActiveElement: () => active, isHTMLElement: node => !!node,
		isAncestorOfActiveElement: node => active === node || active?.parentElement === node,
		CancellationTokenSource: class {
			token = { onCancellationRequested: signal() };
			cancel() { this.token.isCancellationRequested = true; this.token.onCancellationRequested.fire(); }
			dispose() {}
		},
	});
	const picker = {
		items: [], activeItems: [], selectedItems: [], onDidHide: signal(), onDidAccept: signal(),
		show() {}, hide() { this.onDidHide.fire(); }, dispose() {},
		accept(id) { this.selectedItems = this.items.filter(item => item.id === id); this.onDidAccept.fire(); },
	};
	const programs = Object.assign(new EventTarget(), {
		kinds: [terminal, saved, custom], sessions, usual: { id: 'claude', name: 'Claude Code' },
		commandError: text => !text.trim() ? 'Command required.' : undefined,
		async start(id, size, progress, command) {
			calls.push({ id, size, command });
			programs.sessions = [...programs.sessions, { id: 2, isHere: true }];
			return 2;
		},
	});
	const view = Object.assign(Object.create(AgentsView.prototype), {
		programs, shown: sessions[0]?.id, _store: new Store(), inMessage: new Store(), message: element(),
		rows: new Map(), sending: new Map(),
		pendingFocus: new Store(), isBodyVisible: () => true,
		terminals: { sizeOf: () => ({ columns: 80, rows: 24 }), get: () => undefined,
			prepare: id => ({ sendText: (text, enter) => sent.push({ id, text, enter }) }) },
		quickInput: { createQuickPick: () => picker, input: options => { inputs.push(options); return view.answer; } },
		notificationService: { error: error => errors.push(error) },
		update() { this.drawMessage(); },
	});
	const editor = element();
	editor.focus();
	view.update();
	return { view, programs, picker, inputs, errors, calls, sent, editor, focused: () => active, Row, Terminals, element };
}

test('empty panel shows current choices, retains keyboard selection on refresh and never starts the old default', async () => {
	const { view, programs, focused, calls, inputs } = setup([]);
	await view.start();
	const buttons = () => view.message.children;
	assert.deepEqual(buttons().map(button => button.dataset.kind), ['terminal', 'saved-1', 'custom']);
	assert.equal(focused(), buttons()[0]);
	buttons()[1].focus();
	programs.kinds = [terminal, { ...saved, name: 'Renamed' }, custom];
	view.update();
	assert.equal(focused(), buttons()[1]);
	assert.equal(focused().children[1].textContent, 'Renamed');
	programs.kinds = [terminal, custom];
	view.update();
	assert.equal(focused(), buttons()[0]);
	assert.deepEqual(calls, []);
	await buttons()[0].click();
	assert.deepEqual(calls, [{ id: 'terminal', size: { columns: 80, rows: 24 }, command: undefined }]);
	assert.deepEqual(inputs, []);
});

test('New Session tracks enabled choices by id and cancellation leaves the current session alone', async () => {
	const { view, programs, calls, inputs, picker, focused, editor } = setup();
	const pending = view.start();
	assert.deepEqual(picker.items.map(item => item.label), ['Terminal', 'Local', 'Another Command…']);
	picker.activeItems = [picker.items[2]];
	programs.kinds = [terminal, custom];
	programs.dispatchEvent(new Event('change'));
	assert.deepEqual(picker.items.map(item => item.id), ['terminal', 'custom']);
	assert.equal(picker.activeItems[0], picker.items[1]);
	picker.hide();
	await pending;
	assert.equal(view.shown, existing.id);
	assert.equal(focused(), editor);
	assert.deepEqual(calls, []);
	assert.deepEqual(inputs, []);
});

test('saved commands with duplicate names use the selected id without a command prompt', async () => {
	const { view, programs, calls, inputs, picker } = setup();
	programs.kinds = [terminal, saved, { ...saved, id: 'saved-2' }, custom];
	const pending = view.start();
	picker.accept('saved-2');
	await pending;
	assert.deepEqual(calls.map(call => call.id), ['saved-2']);
	assert.deepEqual(inputs, []);
});

test('only Another Command… asks for input and passes the original quoted line once', async () => {
	const { view, picker, calls, inputs } = setup();
	view.answer = '  "tool with spaces" --name "two words"  ';
	const pending = view.start();
	assert.equal(inputs.length, 0);
	picker.accept('custom');
	await pending;
	assert.equal(inputs.length, 1);
	assert.equal(await inputs[0].validateInput('  '), 'Command required.');
	assert.deepEqual(calls, [{ id: 'custom', size: { columns: 80, rows: 24 }, command: view.answer }]);
});

test('cancelled, blank, stale or superseded choices do not start a session', async () => {
	const { view, calls, programs, inputs } = setup([]);
	for (const answer of [undefined, '  ']) {
		view.answer = answer;
		await view.message.children.at(-1).click();
	}
	assert.equal(inputs.length, 2);
	const answer = Promise.withResolvers();
	view.answer = answer.promise;
	const pending = view.message.children.at(-1).click();
	programs.kinds = [terminal];
	answer.resolve('tool');
	await pending;
	assert.deepEqual(calls, []);
});

test('an unselected launch attaches once and receives output without queued text or focus', async () => {
	const { view, programs, focused, element, Terminals, errors } = setup();
	const installed = Promise.withResolvers();
	const attached = [];
	const output = new EventTarget();
	const service = {
		createInstance({ attachPersistentProcess: { id } }) {
			attached.push(id);
			const instance = Object.assign(element(), {
				text: '', onDisposed: signal(), onDidFocus: signal(),
				attachToElement() {}, detachFromElement() {}, setVisible() {},
			});
			output.addEventListener(String(id), event => instance.text += event.detail);
			return instance;
		},
	};
	view.terminals = new Terminals({ invokeFunction: fn => fn({ get: () => service }) });
	view.drawRows = view.drawOffer = view.drawChanges = () => {};
	view.focusSession = () => view.terminals.get(view.shown).focus();
	delete view.update;
	view.select(existing.id);
	const first = focused();
	programs.start = async (_id, _size, progress) => {
		progress('Installing');
		await installed.promise;
		programs.sessions = [existing, { id: 2, isHere: true, state: 'new' }];
		view.update();
		return 2;
	};
	const pending = view.start(saved.id);
	assert.equal(view.message.children[0].textContent, 'Installing');
	view.select(existing.id);
	installed.resolve();
	await pending;
	assert.deepEqual(attached, [existing.id, 2]);
	output.dispatchEvent(new CustomEvent('2', { detail: 'ready' }));
	assert.equal(view.terminals.get(2).text, 'ready');
	assert.equal(first.text, '');
	assert.equal(view.shown, existing.id);
	assert.equal(view.terminals.visible, first);
	assert.equal(focused(), first);
	view.select(2);
	assert.equal(focused().text, 'ready');
	assert.deepEqual(attached, [existing.id, 2]);
	assert.deepEqual(errors, []);
});

test('selecting another session during startup keeps its terminal and isolates queued text', async () => {
	const { view, programs, sent, errors } = setup();
	const started = Promise.withResolvers();
	let report;
	programs.start = async (_id, _size, progress) => { report = progress; return started.promise; };
	const pending = view.start(terminal.id);
	view.type({ key: 'x', preventDefault() {}, stopPropagation() {} });
	view.select(existing.id, false);
	report('late progress');
	programs.sessions = [existing, { id: 2, isHere: true }];
	started.resolve(2);
	await pending;
	assert.equal(view.shown, existing.id);
	assert.deepEqual(sent, [{ id: 2, text: 'x', enter: false }]);
	assert.deepEqual(errors, []);
});

test('finishing startup respects a later editor click and rejects a missing session', async () => {
	for (const removed of [false, true]) {
		const { view, programs, editor, errors } = setup();
		let focused = false;
		view.focusSession = () => { focused = true; };
		if (removed) programs.start = async () => 2;
		const pending = view.start(terminal.id);
		editor.focus();
		await pending;
		assert.equal(focused, false);
		assert.equal(view.shown, removed ? existing.id : 2);
		assert.equal(errors.length, removed ? 1 : 0);
	}
});

test('a session selection cancels a pending command even if the prompt resolves later', async () => {
	const { view, calls, inputs } = setup();
	const answer = Promise.withResolvers();
	view.answer = answer.promise;
	const pending = view.start(custom.id);
	await view.start(terminal.id);
	assert.equal(inputs.length, 1);
	view.select(existing.id, false);
	answer.resolve('tool');
	await pending;
	assert.deepEqual(calls, []);
	assert.equal(view.shown, existing.id);
});

test('an explicit disabled id and a choice removed during acceptance have no fallback', async () => {
	const { view, programs, picker, calls } = setup();
	await view.start('claude');
	const pending = view.start();
	picker.accept(saved.id);
	programs.kinds = [terminal, custom];
	await pending;
	assert.deepEqual(calls, []);
	assert.equal(view.shown, existing.id);
});

test('a failed one-off command cannot leak its text or queued input into the next session', async () => {
	const { view, programs, errors, sent } = setup();
	const start = programs.start;
	view.answer = 'tool "two words"';
	const failed = Promise.withResolvers();
	const starting = Promise.withResolvers();
	programs.start = () => { starting.resolve(); return failed.promise; };
	const pending = view.start(custom.id);
	await starting.promise;
	view.type({ key: 'x', preventDefault() {}, stopPropagation() {} });
	failed.reject(new Error(view.answer));
	await pending;
	assert.deepEqual(errors, ['Command failed to start.']);
	assert.equal(view.shown, existing.id);
	programs.start = start;
	await view.start(terminal.id);
	assert.equal(view.shown, 2);
	assert.deepEqual(sent, []);
});

test('an unsent prompt in a completed agent survives Cancel and requires confirmation to end', async () => {
	const session = { ...existing, state: 'done', label: 'Local 2', session: 'stable' };
	const storage = promptStorage();
	const { view, programs } = setup([session], false, storage);
	const ended = [], confirmations = [];
	programs.end = async id => { ended.push(id); };
	view.dialogService = { async confirm(options) {
		confirmations.push(options);
		return { confirmed: confirmations.length === 2 };
	} };
	view.noteInput(session.id, 'unfinished');
	await view.end(session.id);
	assert.deepEqual(ended, []);
	const warning = { message: 'Unsaved work in Local 2 may be lost.', primaryButton: 'End Session' };
	assert.deepEqual(confirmations, [warning]);
	assert.deepEqual([...storage.entries.values()], ['text']);
	const reloaded = setup([session], false, storage);
	reloaded.view.dialogService = view.dialogService;
	reloaded.programs.end = programs.end;
	await reloaded.view.end(session.id);
	assert.deepEqual(confirmations, [warning, warning]);
	assert.deepEqual(ended, [session.id]);
});

test('a submitted prompt and an exited screen can close without confirmation', async () => {
	const first = { ...existing, state: 'done', session: 'first' };
	const second = { ...first, id: 2, session: 'second' };
	const { view, programs } = setup([first, second]);
	const ended = [];
	programs.end = async id => { ended.push(id); };
	view.dialogService = { confirm: () => assert.fail('unexpected confirmation') };
	view.noteInput(first.id, 'sent');
	view.noteInput(first.id, '\r').written(true);
	view.noteInput(second.id, 'interrupted');
	await view.end(first.id);
	second.state = 'ended';
	await view.end(second.id);
	assert.deepEqual(ended, [first.id, second.id]);
});

function projectPanels(session = { ...existing, state: 'done', session: 'stable' }) {
	const remote = { ...session, id: 42, isHere: false };
	const storage = promptStorage();
	const { view, programs, sent } = setup([session], false, storage);
	const other = setup([remote], false, storage);
	const ended = [], warnings = [];
	programs.end = other.programs.end = async id => { ended.push(id); };
	view.dialogService = other.view.dialogService = { async confirm(options) {
		warnings.push(options.message);
		return { confirmed: false };
	} };
	const terminal = view.terminals.prepare(session.id);
	view.terminals.get = () => terminal;
	view.focusSession = () => {};
	const ask = () => view.ask({ session: session.session, agent: session.agent, file: 'cart.js', line: 3 }, 'Why?');
	const input = text => view.noteInput(session.id, text)?.written(true);
	const elsewhere = text => other.view.noteInput(remote.id, text)?.written(true);
	terminal.sendText = (text, enter) => {
		sent.push({ id: session.id, text, enter });
		input(text + (enter ? '\r' : ''));
	};
	return {
		view, programs, storage, ask, terminal, ended, warnings, sent, input, elsewhere,
		endHere: () => view.end(session.id), endThere: () => other.view.end(remote.id),
	};
}

function terminalBridge(program, view) {
	const source = readFileSync(new URL('../overlay/src/vs/code/browser/chromeExtension/terminals.ts', import.meta.url), 'utf8')
		.replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/@I\w+ /g, '');
	const js = stripTypeScriptTypes(source, { mode: 'transform' }) + '\nreturn ProgramInTerminal;';
	class Emitter {
		fire(input) { input.receipt = view.noteInput(input.id, input.data); }
	}
	const Bridge = new Function('Emitter', 'Disposable', 'registerWorkbenchContribution2', 'WorkbenchPhase', js)(Emitter, class {}, () => {}, {});
	return Object.assign(Object.create(Bridge.prototype), { program });
}

function gatedInput(title, outcome, check) {
	test(title + ': ' + outcome, { timeout: 3000 }, async () => {
		const { Agents } = await import('../../extension/container-tools/agents/index.ts');
		const record = {
			container: 'shop', id: 'agent', labels: { 'cauldron.agent': 'custom', 'cauldron.session': 'stable' },
			state: 'running', status: [{ id: '', state: 'done', began: 10, since: 20 }],
		};
		const snapshot = Promise.withResolvers(), releaseSnapshot = Promise.withResolvers();
		const writing = Promise.withResolvers(), releaseWrite = Promise.withResolvers();
		const received = [];
		const input = new WritableStream({ async write(bytes) {
			const data = new TextDecoder().decode(bytes);
			if (data.endsWith('\r')) {
				writing.resolve();
				await releaseWrite.promise;
				if (outcome === 'failed') throw new Error('Input closed');
			}
			received.push(data);
		} });
		let stream;
		const output = new ReadableStream({ start(controller) {
			stream = controller;
			controller.enqueue(new TextEncoder().encode('Prompt'));
		} });
		const terminals = {
			follow: () => new ReadableStream({ start(controller) { controller.enqueue([record]); } }),
			attach: async () => ({ input, output }),
		};
		const agents = new Agents({
			clients: () => ({ cauldron: { terminals }, docker: { exec: { inspect: async () => ({ Pid: 1 }) } } }),
			place: { name: 'shop', container: 'shop', isEnvironment: true, folder: '/shop' },
			onPrompt() { snapshot.resolve(); return releaseSnapshot.promise; },
		});
		await once(agents, 'change');
		const session = agents.sessions[0];
		assert.equal(session.state, 'done');
		const program = agents.attach(session.id);
		const panels = projectPanels(session);
		const bridge = terminalBridge(program, panels.view);
		const drain = program.output.pipeTo(new WritableStream());
		try {
			await program.started;
			await check({ ...panels, session, bridge, snapshot, releaseSnapshot, writing, releaseWrite, received });
		} finally {
			releaseSnapshot.resolve();
			releaseWrite.resolve();
			stream.close();
			await drain;
		}
	});
}

for (const outcome of ['written', 'overlapping submit', 'later typing', 'detached', 'failed']) {
	gatedInput('cross-project End during an agent snapshot and terminal write', outcome, async ({
		bridge, snapshot, releaseSnapshot, writing, releaseWrite, received, endThere, ask, warnings, ended, elsewhere,
	}) => {
		bridge.input('submitted line');
		bridge.input('\r');
		await snapshot.promise;
		assert.deepEqual(received, ['submitted line']);
		if (outcome === 'overlapping submit') elsewhere('another line\r');
		await endThere();
		assert.deepEqual(ended, [], 'Enter is waiting for the snapshot');
		await assert.rejects(ask(), /Unsent input in custom\./);
		releaseSnapshot.resolve();
		await writing.promise;
		await endThere();
		assert.deepEqual(ended, [], 'the writer has not accepted Enter');
		await assert.rejects(ask(), /Unsent input in custom\./);
		if (outcome === 'later typing') elsewhere('new draft');
		if (outcome === 'detached') await bridge.detach();
		releaseWrite.resolve();
		await new Promise(resolve => setImmediate(resolve));
		await endThere();
		const accepted = outcome === 'written' || outcome === 'overlapping submit';
		assert.deepEqual(ended, accepted ? [42] : []);
		assert.equal(warnings.length, accepted ? 2 : 3);
		if (accepted) assert.deepEqual(received, ['submitted line', '\r']);
		else await assert.rejects(ask(), /Unsent input in custom\./);
	});
}

function markQuestion(view, session) {
	const source = readFileSync(new URL('../overlay/src/vs/code/browser/chromeExtension/mark-box.ts', import.meta.url), 'utf8')
		.replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/@I\w+ /g, '');
	const js = stripTypeScriptTypes(source, { mode: 'transform' }) + '\nsend = ask; return { MarkBox, drafts, draftKey };';
	const forward = (_, mark, text) => view.ask(mark, text);
	const { MarkBox, drafts, draftKey } = new Function('Emitter', 'Disposable', 'ask', js)(class {}, class {}, forward);
	const mark = { session: session.session, agent: session.agent, answer: 1, number: 1, file: 'cart.js', line: 3 };
	const field = { value: 'Why?' }, commands = [], errors = [];
	const draft = new Map([[draftKey(mark), field.value]]);
	drafts.set(mark.answer, draft);
	const box = Object.assign(Object.create(MarkBox.prototype), {
		shown: mark, field, commands: { executeCommand: id => commands.push(id) }, notifications: { error: error => errors.push(error.message) },
	});
	return { send: () => box.ask(mark), field, draft, commands, errors };
}

for (const outcome of ['written', 'failed', 'detached', 'changed prompt']) {
	gatedInput('generated mark waits for terminal acceptance', outcome, async ({
		view, terminal, session, input, elsewhere, bridge, snapshot, releaseSnapshot, writing, releaseWrite, received,
	}) => {
		input('\r');
		const { send, field, draft, commands, errors } = markQuestion(view, session);
		terminal.sendText = (text, enter) => bridge.input(text + (enter ? '\r' : ''));
		const result = send();
		await snapshot.promise;
		if (outcome === 'changed prompt') elsewhere('held');
		releaseSnapshot.resolve();
		if (outcome !== 'changed prompt') await writing.promise;
		await new Promise(resolve => setImmediate(resolve));
		const beforeWrite = [field.value, draft.size, commands.length];
		if (outcome === 'detached') await bridge.detach();
		releaseWrite.resolve();
		await result;
		await new Promise(resolve => setImmediate(resolve));
		if (outcome === 'written') {
			assert.deepEqual(received, ['About cart.js:3: Why?\r']);
			assert.equal(field.value, '');
			assert.equal(draft.size, 0);
			assert.deepEqual(commands, ['cauldron.marks.sent']);
			assert.deepEqual(errors, []);
		} else {
			if (outcome === 'changed prompt') assert.deepEqual(received, []);
			assert.equal(field.value, 'Why?');
			assert.deepEqual([...draft.values()], ['Why?']);
			assert.deepEqual(commands, []);
			assert.equal(errors.length, 1);
		}
		assert.deepEqual(beforeWrite, ['Why?', 1, 0]);
	});
}

test('cross-project End checks the prompt in both directions before removing a session', async () => {
	const { input, elsewhere, endHere, endThere, warnings, ended, storage } = projectPanels();
	elsewhere('\r');
	input('local secret');
	await endThere();
	assert.deepEqual(ended, []);
	input('\r');
	elsewhere('remote secret');
	await endHere();
	assert.deepEqual(ended, []);
	assert.equal(warnings.length, 2);
	assert.doesNotMatch(JSON.stringify([...storage.entries]), /secret/);
	elsewhere('\r');
	await endHere();
	assert.deepEqual(ended, [1]);
});

test('cross-project follow-up respects unsent input, including a continued line', async () => {
	const { ask, sent, input, elsewhere } = projectPanels();
	input('\r');
	elsewhere('remote draft\\');
	await assert.rejects(ask(), /Unsent input in Old\./);
	input('\r');
	await assert.rejects(ask(), /Unsent input in Old\./);
	assert.deepEqual(sent, []);
	elsewhere('rest\r');
	await ask();
	assert.deepEqual(sent, [{ id: 1, text: 'About cart.js:3: Why?', enter: true }]);
});

test('cross-project follow-up checks again after terminal readiness', async () => {
	const { ask, sent, input, elsewhere, terminal } = projectPanels();
	input('\r');
	const ready = Promise.withResolvers();
	terminal.xtermReadyPromise = ready.promise;
	const pending = ask();
	elsewhere('later draft');
	ready.resolve();
	await assert.rejects(pending, /Unsent input in Old\./);
	assert.deepEqual(sent, []);
});

test('cross-project follow-up never submits to a replaced terminal handle', async () => {
	const { ask, sent, input, programs, terminal } = projectPanels();
	input('\r');
	const ready = Promise.withResolvers();
	terminal.processReady = ready.promise;
	const pending = ask();
	await Promise.resolve();
	programs.sessions = [{ ...programs.sessions[0], id: 3 }];
	ready.resolve();
	await assert.rejects(pending, /closed/);
	assert.deepEqual(sent, []);
});

test('cross-project prompt tracking ignores only the submitted mark, including bracketed paste', async () => {
	const { ask, input, ended, endThere, terminal } = projectPanels();
	input('\r');
	terminal.sendText = text => input('\x1b[200~' + text + '\x1b[201~\r');
	await ask();
	terminal.sendText = text => {
		input(text + '\r');
		input('new draft');
	};
	await ask();
	await endThere();
	assert.deepEqual(ended, []);
	await assert.rejects(ask(), /Unsent input in Old\./);
});

test('a missing prompt flag stays unknown after terminal focus and blocks automatic submission', async () => {
	const { ask, sent, input, endHere, warnings, ended } = projectPanels();
	input('\x1b[I');
	await endHere();
	assert.equal(warnings.length, 1);
	assert.deepEqual(ended, []);
	await assert.rejects(ask(), /Input status unavailable\./);
	assert.deepEqual(sent, []);
});

test('a failed prompt flag write cannot leave another project trusting an old empty prompt', async () => {
	const { ask, sent, input, elsewhere, storage, endHere, warnings, ended } = projectPanels();
	input('\r');
	storage.setItem = () => { throw new Error('Storage full'); };
	elsewhere('draft');
	await endHere();
	assert.equal(warnings.length, 1);
	assert.deepEqual(ended, []);
	await assert.rejects(ask(), /Input status unavailable\./);
	storage.getItem = () => { throw new Error('Storage unavailable'); };
	await assert.rejects(ask(), /Input status unavailable\./);
	await endHere();
	assert.equal(warnings.length, 2);
	assert.deepEqual(ended, []);
	assert.deepEqual(sent, []);
});

test('a terminal with unsaved work requires confirmation and a successful exit has a close action', async () => {
	const session = { ...existing, state: 'new', agent: 'Terminal', label: 'Terminal 2', needsEndConfirmation: true };
	const { view, programs, Row } = setup([session]);
	const ended = [];
	programs.end = async id => { ended.push(id); };
	let confirmations = 0;
	view.dialogService = { async confirm() { confirmations++; return { confirmed: false }; } };
	const row = new Row();
	row.update(session, true);
	assert.equal(row.end['aria-label'], 'End Terminal 2');
	await view.end(session.id);
	assert.equal(confirmations, 1);
	assert.deepEqual(ended, []);
	Object.assign(session, { state: 'ended', exitCode: 0, needsEndConfirmation: false, text: 'Exit code 0' });
	row.update(session, true);
	assert.equal(row.element['aria-label'], 'Terminal 2, shop, Exit code 0');
	assert.equal(row.end['aria-label'], 'Close Terminal 2');
	assert.match(row.sign.className, /check/);
	await view.end(session.id);
	assert.equal(confirmations, 1);
	assert.deepEqual(ended, [session.id]);
});

test('a live agent error keeps its draft and offers End until the process exits', async () => {
	const session = { ...existing, state: 'done', session: 'stable' };
	const storage = promptStorage();
	const { view, programs, Row } = setup([session], false, storage);
	const row = new Row();
	view.rows.set(session.id, row);
	row.update({ ...session }, true);
	const ended = [];
	programs.end = async id => { ended.push(id); };
	view.dialogService = { async confirm() { return { confirmed: false }; } };
	view.noteInput(session.id, 'unfinished');
	Object.assign(session, { state: 'error', text: 'Limit reached', needsEndConfirmation: true });
	view.syncDrafts([session]);
	assert.deepEqual([...storage.entries.values()], ['text']);
	row.update({ ...session }, true);
	assert.equal(row.element['aria-label'], 'Old, shop, Limit reached');
	assert.equal(row.end['aria-label'], 'End Old');
	await view.end(session.id);
	assert.deepEqual(ended, []);
	Object.assign(session, { state: 'done', needsEndConfirmation: false });
	await view.end(session.id);
	assert.deepEqual(ended, []);
	Object.assign(session, { state: 'ended', exitCode: 7, text: 'Exit code 7' });
	view.syncDrafts([session]);
	assert.equal(storage.entries.size, 0);
	row.update(session, true);
	assert.equal(row.end['aria-label'], 'Close Old');
	await view.end(session.id);
	assert.deepEqual(ended, [session.id]);
});

function sessionList(sessions, mac) {
	const { view, programs, focused, element, sent } = setup(sessions, mac);
	view.list = element();
	view.surface = element();
	view.rows = new Map();
	view.rows.deleteAndDispose = id => { view.rows.get(id).dispose(); view.rows.delete(id); };
	view.drawRows();
	const row = id => view.rows.get(id).element;
	const press = (key, handled = true, repeat = false) => {
		let prevented = false, stopped = false;
		focused().keydown({
			target: focused(), repeat, equals: code => code === key,
			preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
		});
		assert.equal(prevented, handled, `default handling for key ${key}`);
		assert.equal(stopped, handled);
	};
	return { view, programs, row, focused, press, sent };
}

test('session row shortcuts open the other project without selecting its terminal', () => {
	for (const mac of [false, true]) {
		const other = { ...existing, id: 2, project: 'blog', isHere: false };
		const { view, programs, row, focused, press, sent } = sessionList([existing, other], mac);
		const opened = [];
		programs.open = id => opened.push(id);
		row(existing.id).focus();
		press(KeyMod.CtrlCmd | KeyCode.Enter, false);
		press(KeyCode.DownArrow);
		assert.ok(focused() === row(other.id));
		press(KeyCode.Tab, false);
		press(KeyMod.CtrlCmd | KeyCode.Enter);
		assert.deepEqual(opened, [other.id]);
		assert.equal(view.shown, existing.id);
		assert.ok(focused() === row(other.id));
		assert.match(focused().ariaDescription, mac ? /Open Environment \(Cmd\+Enter\)/ : /Open Environment \(Ctrl\+Enter\)/);
		assert.deepEqual(sent, []);
	}
});

test('Resume keeps the selected session when the engine replaces all terminal handles', () => {
	const selected = { ...existing, session: 'selected', isHere: false, project: 'blog' };
	const other = { ...existing, id: 2, session: 'other' };
	const { view, programs, row } = sessionList([selected, other]);
	const shown = [];
	view.terminals = { keep() {}, show(id) { shown.push(id); } };
	view.drawOffer = view.drawChanges = () => {};
	delete view.update;
	programs.sessions = [{ ...selected, id: 3 }, { ...other, id: 4 }];
	view.update();
	assert.deepEqual(shown, [3]);
	assert.equal(view.shownSession, 'selected');
	assert.equal(row(3)['aria-selected'], 'true');
	programs.sessions = [programs.sessions[1]];
	view.update();
	assert.deepEqual(shown, [3, 4]);
	assert.equal(view.shownSession, 'other');
});

test('a standalone session destination offers Open Container on Ctrl/Cmd+Enter', () => {
	const other = { ...existing, id: 2, project: 'buildbox', standaloneContainer: 'b'.repeat(64), isHere: false };
	const { programs, row, press } = sessionList([existing, other]);
	const opened = [];
	programs.open = id => opened.push(id);
	row(other.id).focus();
	press(KeyMod.CtrlCmd | KeyCode.Enter);
	assert.deepEqual(opened, [other.id]);
	assert.match(row(other.id).ariaDescription, /Open Container \(Ctrl\+Enter\)/);
});

test('a modified double-click opens a session in a separate tab', () => {
	const project = { ...existing, id: 2, project: 'blog', isHere: false };
	const box = { ...project, id: 3, project: 'buildbox', standaloneContainer: 'b'.repeat(64) };
	const { view, programs, row } = sessionList([existing, project, box]);
	const opened = [];
	programs.open = (id, { apart = false } = {}) => opened.push([id, apart]);
	const doubleClick = (id, ctrlKey, metaKey, target = row(id)) => row(id).dblclick({ ctrlKey, metaKey, target });
	row(box.id).click();
	assert.equal(view.shown, box.id);
	doubleClick(existing.id, false, false);
	assert.deepEqual(opened, []);
	doubleClick(box.id, false, false);
	doubleClick(project.id, false, false);
	doubleClick(box.id, false, true);
	doubleClick(project.id, true, false);
	doubleClick(existing.id, false, true);
	doubleClick(box.id, false, true, view.rows.get(box.id).end);
	assert.deepEqual(opened, [[box.id, false], [project.id, false], [box.id, true], [project.id, true], [existing.id, true]]);
});

test('session row shortcuts confirm End and close an exited screen', async () => {
	for (const mac of [false, true]) {
		const other = { ...existing, id: 2 };
		const { view, programs, row, focused, press, sent } = sessionList([existing, other], mac);
		const ended = [];
		programs.end = async id => { ended.push(id); };
		let confirmations = 0;
		view.dialogService = { async confirm() { return { confirmed: ++confirmations === 2 }; } };
		row(other.id).focus();
		press(KeyCode.Delete, true, true);
		assert.equal(confirmations, 0);
		press(KeyCode.Delete);
		await Promise.resolve();
		assert.equal(confirmations, 1);
		assert.deepEqual(ended, []);
		press(mac ? KeyMod.CtrlCmd | KeyCode.Backspace : KeyCode.Delete);
		await Promise.resolve();
		assert.deepEqual(ended, [other.id]);
		programs.sessions = [{ ...existing, state: 'ended', exitCode: 0 }];
		view.drawRows();
		assert.ok(focused() === row(existing.id));
		assert.equal(focused().ariaDescription, mac ? 'Close Session (Cmd+Backspace)' : 'Close Session (Delete)');
		press(KeyCode.Delete);
		assert.equal(confirmations, 2);
		assert.deepEqual(ended, [other.id, existing.id]);
		programs.sessions = [];
		view.drawRows();
		assert.ok(focused() === view.surface);
		assert.deepEqual(sent, []);
	}
});

test('session arrows follow visible rows after an expired screen moves in the feed', () => {
	const next = { ...existing, id: 2 }, last = { ...existing, id: 3 };
	const { view, programs, row, focused, press } = sessionList([existing, next]);
	const first = row(existing.id);
	first.focus();
	const expired = { ...existing, state: 'ended', exitCode: 0 };
	programs.sessions = [next, expired];
	view.drawRows();
	assert.ok(focused() === first);
	press(KeyCode.DownArrow);
	assert.ok(focused() === row(next.id), 'Down moves to the row below the expired screen');
	programs.sessions = [next, last, expired];
	view.drawRows();
	assert.deepEqual([first, row(next.id), row(last.id)].map(el => view.list.children.indexOf(el)), [0, 1, 2]);
	press(KeyCode.DownArrow);
	assert.ok(focused() === row(last.id));
	press(KeyCode.UpArrow);
	assert.ok(focused() === row(next.id));
	assert.equal(view.shown, existing.id);
	press(KeyCode.Enter);
	assert.equal(view.shown, next.id);
	first.focus();
	press(KeyCode.Space);
	assert.equal(view.shown, existing.id);
});

test('early exit reports undelivered text and leaves the completed session visible', async () => {
	const { view, programs, sent, errors } = setup();
	programs.start = async () => {
		programs.sessions = [existing, { id: 2, isHere: true, state: 'ended', exitCode: 0 }];
		return 2;
	};
	const pending = view.start(terminal.id);
	view.type({ key: 'x', preventDefault() {}, stopPropagation() {} });
	await pending;
	assert.equal(view.shown, 2);
	assert.deepEqual(sent, []);
	assert.deepEqual(errors, ['Session ended before input was sent.']);
});
