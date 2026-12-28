// Debuggers that somebody has installed, next to those that Cauldron brings. Each of them is a small one, made here: it
// stops at the first breakpoint that it gets, and says who it is. On the real machine. The whole way with a real one is
// in go.test.mjs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until as waitFor } from './harness.mjs';
import { make } from './made.mjs';

const FOLDER = '/workspaces/shop';
/** On a PC with much else to do, everything takes long, and nothing here is about the time. */
const until = (what, check) => waitFor(what, check, 120_000);

/** Answers for `type`, and nothing in it knows a program: it only shows what it was started with. */
const adapterOf = type => `
	class Adapter {
		#send = new vscode.EventEmitter(); onDidSendMessage = this.#send.event; #seq = 1; #stop; #config;
		#tell(message) { this.#send.fire({ seq: this.#seq++, ...message }); }
		handleMessage({ seq, command, arguments: args }) {
			const answer = body => this.#tell({ type: 'response', request_seq: seq, success: true, command, body });
			const event = (event, body) => this.#tell({ type: 'event', event, body });
			if (command === 'initialize') return answer({ supportsConfigurationDoneRequest: true });
			if (command === 'launch' || command === 'attach') { this.#config = args; answer(); return event('initialized'); }
			if (command === 'setBreakpoints') { if (args.breakpoints[0]) this.#stop ??= { source: args.source, line: args.breakpoints[0].line }; return answer({ breakpoints: args.breakpoints.map(({ line }) => ({ verified: true, line })) }); }
			if (command === 'configurationDone') { answer(); if (this.#stop) event('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true }); return; }
			if (command === 'threads') return answer({ threads: [{ id: 1, name: 'main' }] });
			if (command === 'stackTrace') return answer({ stackFrames: [{ id: 1, name: 'main', column: 1, ...this.#stop }], totalFrames: 1 });
			if (command === 'scopes') return answer({ scopes: [{ name: 'Local', variablesReference: 1, expensive: false }] });
			if (command === 'variables') return answer({ variables: [['who', '${type}'], ['request', this.#config.request], ['process', this.#config.processId], ['mode', this.#config.mode]].map(([name, value]) => ({ name, value: String(value), variablesReference: 0 })) });
			answer();
			if (command === 'continue' || command === 'disconnect') event('terminated');
		}
		dispose() {}
	}`;

/** As the code of an extension. */
const debuggerOf = (type, resolve = '') => `
	const vscode = require('vscode');
	${adapterOf(type)}
	exports.activate = () => {
		// Some ask their program for its version first, and are active in the meantime.
		setTimeout(() => vscode.debug.registerDebugAdapterDescriptorFactory('${type}', { createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(new Adapter()) }), 4000);
		${resolve}
	};`;

/** As a program of its own, which speaks on its input and output. */
const programOf = type => `
	const vscode = { EventEmitter: class { event = listener => { this.fire = listener; }; } };
	${adapterOf(type)}
	const adapter = new Adapter();
	adapter.onDidSendMessage(message => {
		const text = JSON.stringify(message);
		process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\\r\\n\\r\\n' + text);
	});
	let rest = Buffer.alloc(0);
	process.stdin.on('data', data => {
		rest = Buffer.concat([rest, data]);
		for (;;) {
			const begin = rest.indexOf('\\r\\n\\r\\n') + 4;
			const end = begin + Number(/Content-Length: (\\d+)/.exec(rest.subarray(0, begin))?.[1]);
			if (begin < 4 || !(rest.length >= end)) return;
			const message = JSON.parse(rest.subarray(begin, end));
			rest = rest.subarray(end);
			adapter.handleMessage(message);
		}
	});`;

const packs = {
	// It is only named in package.json, and no event starts the extension. Many older ones are like this.
	named: make('named', {
		files: { 'adapter.js': programOf('named') },
		contributes: { debuggers: [{ type: 'named', label: 'Named', program: './media/adapter.js', runtime: 'node', languages: ['plum'] }] },
	}),
	// A language of its own, and how it gets into a program that runs, as the released ones write it.
	plum: make('plum', {
		activationEvents: ['onDebugResolve:plum'],
		contributes: {
			languages: [{ id: 'plum', extensions: ['.plum'] }], breakpoints: [{ language: 'plum' }],
			debuggers: [{
				type: 'plum', label: 'Plum', languages: ['plum'],
				configurationAttributes: { attach: { properties: { processId: { type: 'integer' } } } },
				configurationSnippets: [{ label: 'Attach', body: { name: '\${1:Attach}', type: 'plum', request: 'attach', mode: 'local', processId: 0, preLaunchTask: 'never' } }],
			}],
		},
	}, debuggerOf('plum', "vscode.debug.registerDebugConfigurationProvider('plum', { resolveDebugConfiguration: (folder, config) => config.type ? config : { type: 'plum', request: 'launch', name: 'Plum' } });")),
	// Writes what it does, and then nothing until somebody ends it.
	slow: make('slow', {
		activationEvents: ['onDebugResolve:slow'],
		contributes: { languages: [{ id: 'slow', extensions: ['.slow'] }], breakpoints: [{ language: 'slow' }], debuggers: [{ type: 'slow', label: 'Slow', languages: ['slow'] }] },
	}, debuggerOf('slow', "vscode.debug.registerDebugConfigurationProvider('slow', { resolveDebugConfiguration: () => ({ type: 'slow', request: 'launch', name: 'Slow' }) });")
		.replace("if (command === 'launch'", "if (command === 'launch' && args.type === 'slow') return event('output', { category: 'console', output: 'Building the jam' });\n\t\t\tif (command === 'launch'")),
	// The same type as our own.
	snake: make('snake', { activationEvents: ['onDebugResolve:debugpy'], contributes: { debuggers: [{ type: 'debugpy', label: 'Snake', languages: ['python'] }] } }, debuggerOf('debugpy')),
	// Says what it can see from the beginning.
	late: make('late', { activationEvents: ['*'] }, `
		const { commands, debug, tasks } = require('vscode');
		exports.activate = () => commands.registerCommand('late.sees', async () => ({
			session: debug.activeDebugSession?.name, frame: debug.activeStackItem?.frameId !== undefined, tasks: tasks.taskExecutions.map(({ task }) => task.name),
			threads: (await debug.activeDebugSession?.customRequest('threads'))?.threads.length,
		}));`),
	// Registers one of each kind that VS Code asks for later.
	brings: make('brings', {
		activationEvents: ['*'],
		contributes: {
			taskDefinitions: [{ type: 'brings' }],
			problemMatchers: [{ name: 'brings', owner: 'brings', fileLocation: ['relative', '${workspaceFolder}'], pattern: { regexp: '^(.*):(\\d+): (.*)$', file: 1, line: 2, message: 3 } }],
			terminal: { profiles: [{ id: 'brings.shell', title: 'Brings' }] },
		},
	}, `
		const { commands, languages, tasks, tests, window, workspace, ShellExecution, Task } = require('vscode');
		exports.activate = () => {
			const since = Date.now();
			let tested = 0;
			tasks.registerTaskProvider('brings', { provideTasks: () => [new Task({ type: 'brings' }, workspace.workspaceFolders[0], 'complains', 'brings', new ShellExecution('echo jam.plum:2: $(cat word)'), '$brings')] });
			window.registerTerminalProfileProvider('brings.shell', { provideTerminalProfile: () => ({ options: { name: 'Brings', shellPath: '/bin/sh', shellArgs: ['-c', 'touch /tmp/brought; exec sh'] } }) });
			const controller = tests.createTestController('brings', 'Brings');
			controller.items.add(controller.createTestItem('one', 'One'));
			controller.createRunProfile('Run', 1, request => { const run = controller.createTestRun(request); tested++; run.end(); }, true);
			commands.registerCommand('brings.has', () => ({ since, tested, problems: languages.getDiagnostics().flatMap(([, all]) => all.map(({ message }) => message)) }));
		};`),
};
const files = {
	'.cauldron': 'dev:\n  image: python:3.13-alpine\n',
	'jam.plum': 'one\ntwo\nthree\nfour\n',
	'jam.slow': 'one\ntwo\n',
	'app/main.py': 'import time\n\ntotal = 0\nfor price in [4, 16]:\n    total += price\nprint("Together", total)\n',
	'.vscode/tasks.json': JSON.stringify({ version: '2.0.0', tasks: [{ label: 'waits', type: 'shell', command: 'sleep 600', problemMatcher: [] }, { label: 'leaves a file', type: 'shell', command: 'touch ran', problemMatcher: [] }] }),
};
let home, shop, store;
const { open, clickNextTo, standsAt, hasVariable, isOver } = hands(() => shop, FOLDER);
const press = key => shop.page.keyboard.press(key);
const said = () => shop.text('.notifications-toasts');
const noBreakpoints = () => shop.start('workbench.debug.viewlet.action.removeAllBreakpoints');
/** What a test has to undo at its end, also when it fails. */
let afterwards = [];
/** With SHOTS=folder, a test that fails leaves a picture. The next one starts without its program and breakpoints. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		await endAll().catch(() => {});
		throw new Error(`${error.message}\n${shop.log.filter(line => !/DisposableStore|CloudSandbox/.test(line)).slice(-12).join('\n').slice(0, 2500)}`, { cause: error });
	}
	await endAll();
});
async function endAll() {
	for (const undo of afterwards) await undo();
	afterwards = [];
	if (await shop.page.evaluate(() => document.querySelector('.debug-toolbar')?.checkVisibility())) {
		await shop.start('workbench.action.debug.stop');
		await isOver();
	}
	await noBreakpoints();
}

before(async () => {
	store = await desktopExtensions(Object.values(packs));
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, files);
});
after(async () => {
	await home?.close();
	store?.close();
});

test('an extension that is installed while something is being debugged sees it, and the tasks that run', async () => {
	await shop.start('workbench.action.tasks.runTask', 'waits');
	await until('the task', async () => (await home.exec('shop-dev', 'ps -ef')).includes('sleep 600'));
	await open('app/main.py');
	await clickNextTo(5);
	await press('F5');
	await standsAt(5);
	await store.install(shop, packs.late);
	const sees = await until('the extension', () => shop.command('late.sees').catch(() => undefined));
	assert.deepEqual(sees, { session: 'python main.py', frame: true, tasks: ['waits'], threads: 1 });
	await shop.start('workbench.action.debug.stop');
	await isOver();
});

test('F5 waits for an extension that is being installed, and then takes the debugger that knows the language', async () => {
	await open('jam.plum');
	// Until it is there, not even the language is known.
	const goOn = store.hold();
	afterwards.push(goOn);
	await store.install(shop, packs.plum);
	await until('the installation', async () => /Installing 'plum'/.test(await said()));
	await press('F5');
	await until('the notice', async () => /plum is being installed\. Debugging starts after that/.test(await said()));
	goOn();
	await until('the language', async () => (await shop.text('.statusbar')).includes('plum'));
	await until('the program', () => shop.page.evaluate(() => document.querySelector('.debug-toolbar')?.checkVisibility()));
	assert.doesNotMatch(await said(), /nothing here that Cauldron/);
	await shop.start('workbench.action.debug.stop');
	await isOver();
	await clickNextTo(2);
	await press('F5');
	await standsAt(2);
	await hasVariable('request', 'launch');
	await press('F5');
	await isOver();
	assert.doesNotMatch(await said(), /nothing here that Cauldron/);
});

/** Whether a click gets into a program that runs already, with the debugger of `plum`. */
async function clickGetsIn() {
	await open('jam.plum');
	await until('the language', async () => (await shop.text('.statusbar')).includes('plum'));
	// Busybox does what follows its name, also with the path of a file at its end, as debug information has it.
	const pid = (await home.exec('shop-dev', `cd ${FOLDER} && cp /bin/busybox busybox-jam && printf %s ${FOLDER}/jam.plum >> busybox-jam && (./busybox-jam sleep 900 >/dev/null 2>&1 & echo $!)`)).trim();
	await clickNextTo(3);
	await standsAt(3);
	await hasVariable('who', 'plum');
	await hasVariable('process', pid);
	// From its own example, without the task in it.
	await hasVariable('mode', 'local');
	await shop.start('workbench.action.debug.stop');
	await isOver();
	assert.match(await home.exec('shop-dev', 'ps -ef'), /busybox-jam sleep 900/);
	await noBreakpoints();
	await home.exec('shop-dev', `kill ${pid}`);
}

test('a click next to a line gets into a program that was built from the file', async () => {
	await clickGetsIn();
});

/** What `brings` can say of itself, when it runs. */
const has = () => shop.command('brings.has').catch(() => undefined);
async function startExtensionsAgain() {
	const { since } = await has();
	await shop.start('workbench.action.restartExtensionHost');
	await until('the extension to have started again', async () => (await has())?.since > since);
}

test('tasks run, and their errors are found, also after a new start of the extensions', async () => {
	await store.install(shop, packs.brings);
	await until('the extension', has);
	for (const round of ['before', 'after']) {
		if (round === 'after') {
			await home.exec('shop-dev', `rm -f ${FOLDER}/ran`);
			await startExtensionsAgain();
		}
		await home.exec('shop-dev', `echo too sweet ${round} > ${FOLDER}/word`);
		await shop.start('workbench.action.tasks.runTask', 'leaves a file');
		await until(`a task of tasks.json, ${round}`, async () => (await home.exec('shop-dev', `ls ${FOLDER}`)).split(/\s+/).includes('ran'));
		await open('app/main.py');
		await shop.start('workbench.action.tasks.runTask', 'brings: complains');
		await until(`a task of an extension with its errors, ${round}`, async () => (await has())?.problems.includes(`too sweet ${round}`));
		const row = await until(`the error in the list, ${round}`, async () => {
			// Each time, because the task shows its terminal when it starts.
			await shop.start('workbench.actions.view.problems');
			for (const one of await shop.page.$$('.markers-panel .monaco-list-row')) {
				if ((await one.evaluate(element => element.textContent)).includes(`too sweet ${round}`)) return one;
			}
		});
		await row.click();
		await until(`the place of the error, ${round}`, async () => {
			const status = await shop.text('.statusbar');
			return status.includes('Ln 2,') && status.includes('plum');
		});
		await until(`the line under it, ${round}`, () => shop.page.$('.editor-group-container.active .squiggly-error'));
	}
});

test('terminals, tests and debuggers of extensions work, also after a new start of the extensions', async () => {
	for (const round of ['before', 'after']) {
		if (round === 'after') {
			await home.exec('shop-dev', 'rm -f /tmp/brought');
			await startExtensionsAgain();
		}
		await until(`its profile, ${round}`, async () => {
			// VS Code looks for profiles every two seconds at most, and an open list stays as it is.
			await press('Escape');
			await shop.start('workbench.action.terminal.newWithProfile');
			await new Promise(done => setTimeout(done, 700));
			return (await shop.text('.quick-input-widget')).includes('Brings');
		});
		await shop.page.keyboard.type('Brings');
		await press('Enter');
		await until(`its terminal, ${round}`, async () => (await home.exec('shop-dev', 'ls /tmp')).includes('brought'));
		await shop.start('testing.runAll');
		await until(`its tests, ${round}`, async () => (await has())?.tested > 0);
		await clickGetsIn();
	}
});

test('a debugger that needs long says what it does, and somebody can end it', async () => {
	await store.install(shop, packs.slow);
	await open('jam.slow');
	await until('the language', async () => (await shop.text('.statusbar')).includes('slow'));
	await press('F5');
	await until('the notice', async () => /Starting to debug Slow.*Building the jam/s.test(await said()));
	await until('the same in the console', async () => (await shop.text('.repl .monaco-list-row')).includes('Building the jam'));
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(one => one.textContent === 'Cancel').click());
	await until('its end', async () => !(await said()).includes('Starting to debug'));
	await isOver();
});

test('F5 right after a start finds a debugger that is only named in package.json', async () => {
	await store.install(shop, packs.named);
	const launch = { version: '0.2.0', configurations: [{ name: 'Named', type: 'named', request: 'launch' }] };
	await home.exec('shop-dev', `mkdir -p ${FOLDER}/.vscode && printf %s '${JSON.stringify(launch)}' > ${FOLDER}/.vscode/launch.json`);
	afterwards.push(() => home.exec('shop-dev', `rm ${FOLDER}/.vscode/launch.json`));
	await open('jam.plum');
	await clickNextTo(2);
	// The host is as new as after the first installation, and nobody waits for it.
	await shop.start('workbench.action.restartExtensionHost');
	await press('F5');
	await standsAt(2);
	await hasVariable('who', 'named');
	await shop.start('workbench.action.debug.stop');
	await isOver();
	assert.doesNotMatch(await said(), /Cannot find debug adapter/);
});

test('an installed debugger answers for its type in the place of ours, and ours is back when it is gone', async () => {
	await store.install(shop, packs.snake);
	await open('app/main.py');
	await clickNextTo(5);
	await press('F5');
	await hasVariable('who', 'debugpy');
	await press('F5');
	await isOver();
	await shop.start('workbench.extensions.uninstallExtension', 'by-snake.snake');
	// As on a PC, one that has run stays until then.
	await shop.start('workbench.action.restartExtensionHost');
	await sleep(3000);
	await press('F5');
	await hasVariable('price', '4');
	await shop.start('workbench.action.debug.stop');
	await isOver();
});
