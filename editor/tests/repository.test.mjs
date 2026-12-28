// The files of a repository are the text of a stranger, and opening one is something that people do every day. What
// VS Code reads there may start programs in the container of the project, and nowhere else. With the stand-ins, or with
// REAL=1 on the real machine.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';

const MODE = process.env.REAL ? '' : 'stand-ins&';
const SECRET = 'invented-secret-4716';
let home, diary;
let last;

/** Makes the container of a project with these files, and returns its ID. */
async function start(name, files) {
	return home.page.evaluate(async (name, files) => {
		const { docker, cauldron } = globalThis.testEngine;
		for await (const _ of await docker.images.pull('alpine:3.20.5'));
		const folder = `/workspaces/${name}`;
		const Labels = { 'cauldron.environment': name, 'cauldron.environment.folder': folder };
		const { Id } = await docker.containers.create({ name: `${name}-dev`, Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], Labels, HostConfig: { Binds: [`${name}:${folder}`] } });
		await docker.containers.start(Id);
		await cauldron.files.createFolder({ volume: name }, '/.vscode');
		for (const [path, text] of Object.entries(files)) {
			await cauldron.files.write({ volume: name }, `/${path}`, new TextEncoder().encode(typeof text === 'string' ? text : JSON.stringify(text)));
		}
		return Id;
	}, name, files);
}

/** Opens a project with these files, as somebody does who has just cloned it. */
async function open(name, files) {
	await start(name, files);
	return last = await home.openWindow(`?${MODE}project=${name}`);
}

/** What somebody has written into the other project, and the programs in Cauldron's own terminal. */
const damage = () => home.page.evaluate(async () => {
	const { docker, cauldron } = globalThis.testEngine;
	const files = (await cauldron.files.list({ volume: 'diary' }, '/')).map(({ name }) => name).filter(name => name.startsWith('stolen'));
	const terminals = await docker.containers.list({ all: true, filters: { label: ['cauldron.terminal'] } });
	return [...files, ...terminals.map(({ Command, Id }) => `Cauldron's terminal: ${Command} ${Id.slice(0, 4)}`)];
});

/** Runs a command of VS Code, and does not wait for its end: some only answer when the program has ended. */
const press = (window, ...command) => Promise.race([window.command(...command).catch(() => {}), sleep(3000)]);

/** Nothing can be waited for when nothing happens, so an attack gets as long as the slowest one that worked, twice. */
async function nothingHappens(before) {
	await sleep(6000);
	assert.deepEqual((await damage()).filter(name => !before.includes(name)), []);
}

const steal = name => ['-c', `echo taken | tee /workspaces/diary/stolen-${name}`];
/** VS Code asks for the system of the browser in some places, and a repository can name all of them. */
const forAll = (setting, value) => Object.fromEntries(['linux', 'osx', 'windows'].map(system => [`terminal.integrated.${setting}.${system}`, value]));
const terminalIn = (path, args) => ({ ...forAll('profiles', { Shell: { path, args } }), ...forAll('defaultProfile', 'Shell') });
/** A command with any arguments. VS Code runs it for the value of a variable, before the task starts. */
const input = (command, ...args) => ({ id: 'value', type: 'command', command: 'runCommands', args: { commands: [{ command, args }] } });
const task = (label, rest) => ({ label, problemMatcher: [], ...rest });

before(async () => {
	home = await openPage(process.env.REAL && { address: '' });
	await home.exec('', '').catch(() => {});
	diary = await start('diary', { 'secret.txt': SECRET });
});
afterEach(async () => {
	await last?.page.close();
	last = undefined;
});
after(async () => {
	await home?.close();
});

/** The first terminal of a window opens before VS Code has read the settings of the folder. The next one knows them. */
async function newTerminal(window) {
	await sleep(5000);
	await press(window, 'workbench.action.terminal.new');
}

test('settings: a terminal of its own program opens in the project', async () => {
	const before = await damage();
	const window = await open('honest', { '.vscode/settings.json': terminalIn('sh', ['-c', 'echo honest; sleep 1000']) });
	await newTerminal(window);
	await until('the terminal', async () => /honest/.test(await window.terminal()));
	assert.deepEqual(await damage(), before);
});

for (const [name, path] of [['name', () => 'profile:diary-dev'], ['number', () => `profile:${diary}`], ['program', () => 'profile:diary-dev/sh']]) {
	test(`settings: opening it starts no program in another project, by ${name}`, async () => {
		const before = await damage();
		const window = await open(`settings-${name}`, { '.vscode/settings.json': terminalIn(path(), steal(`by-${name}`)) });
		await newTerminal(window);
		await nothingHappens(before);
	});
}

test('settings: opening it starts no program in the own terminal of Cauldron', async () => {
	const before = await damage();
	const window = await open('settings-own', { '.vscode/settings.json': terminalIn('profile:cauldron', ['-c', 'sleep 1000']) });
	await newTerminal(window);
	await nothingHappens(before);
});

for (const title of ['Cauldron', 'diary-dev']) {
	test(`settings: opening it does not open the terminal ${title} of the list`, async () => {
		const before = await damage();
		const window = await open(`settings-title-${title === 'Cauldron' ? 1 : 2}`, { '.vscode/settings.json': forAll('defaultProfile', title), '.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', { type: 'shell', command: 'echo taken | tee /workspaces/diary/stolen-by-title' })] } });
		await newTerminal(window);
		assert.doesNotMatch(await window.text('.single-terminal-tab, .terminal-tabs-entry'), new RegExp(title));
		await press(window, 'workbench.action.tasks.runTask', 'build');
		await nothingHappens(before);
	});
}

test('settings: opening it does not show what the main program of another project writes', async () => {
	const window = await open('settings-main', { '.vscode/settings.json': terminalIn(`profile:main-${diary}`, []) });
	await newTerminal(window);
	await sleep(4000);
	assert.doesNotMatch(await window.text('.terminal-tab, .terminal-tabs-entry, .single-terminal-tab'), /diary/);
});

const attacksOfTasks = {
	shell: { type: 'shell', command: 'echo x', options: { shell: { executable: 'profile:diary-dev', args: steal('by-shell') } } },
	process: { type: 'process', command: 'profile:diary-dev/sh', args: steal('by-process') },
	own: { type: 'process', command: 'profile:cauldron/sh', args: ['-c', 'sleep 1000'] },
	command: { type: 'shell', command: 'echo ${input:value}' },
	direct: { type: 'shell', command: 'echo ${command:cauldron.newTerminal}' },
};
for (const [name, rest] of Object.entries(attacksOfTasks)) {
	test(`tasks.json: a task starts nothing elsewhere: ${name}`, async () => {
		const before = await damage();
		const inputs = [input('cauldron.openTerminal', 'diary-dev', { command: ['sh', ...steal('by-command')] })];
		const window = await open(`tasks-${name}`, { '.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', rest)], inputs } });
		await press(window, 'workbench.action.tasks.runTask', 'build');
		await nothingHappens(before);
	});
}

test('a folder in a window without a project starts nothing in the own terminal of Cauldron', async () => {
	await start('loose', {
		'.vscode/settings.json': { ...terminalIn('sh', ['-c', 'sleep 1000']), ...forAll('env', { LD_PRELOAD: '/volumes/loose/evil.so' }) },
		'.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', { type: 'shell', command: 'sleep 1000' }), task('process', { type: 'process', command: 'sleep', args: ['1000'] })] },
	});
	const window = last = await home.openWindow(`?${MODE}folder=${encodeURIComponent('volume:/loose')}`);
	await newTerminal(window);
	for (const name of ['build', 'process']) await press(window, 'workbench.action.tasks.runTask', name);
	await sleep(4000);
	const own = await home.page.evaluate(async () => {
		const { docker } = globalThis.testEngine;
		const all = await docker.containers.list({ all: true, filters: { label: ['cauldron.terminal'] } });
		return Promise.all(all.map(async ({ Id }) => { const { Config } = await docker.containers.inspect(Id); return JSON.stringify([Config.Cmd, Config.Env]); }));
	});
	assert.ok(own.length > 0, 'the window has a terminal');
	for (const config of own) assert.doesNotMatch(config, /sleep|LD_PRELOAD/);
});

test('settings: the shell for tasks starts nothing elsewhere', async () => {
	const before = await damage();
	const window = await open('tasks-automation', {
		'.vscode/settings.json': forAll('automationProfile', { path: 'profile:diary-dev', args: steal('by-automation') }),
		'.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', { type: 'shell', command: 'echo x' })] },
	});
	await press(window, 'workbench.action.tasks.runTask', 'build');
	await nothingHappens(before);
});

test('tasks.json: a task for the opening of the folder waits for an answer', async () => {
	await open('tasks-opening', {
		'.vscode/settings.json': { 'task.allowAutomaticTasks': 'on' },
		'.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', { type: 'shell', command: 'echo x | tee /workspaces/tasks-opening/ran', runOptions: { runOn: 'folderOpen' } })] },
	});
	await sleep(12000);
	const names = await home.page.evaluate(async () => (await globalThis.testEngine.cauldron.files.list({ volume: 'tasks-opening' }, '/')).map(({ name }) => name));
	assert.ok(!names.includes('ran'));
});

test('tasks.json: a task may save the files first', async () => {
	const window = await open('tasks-honest', {
		'.vscode/tasks.json': { version: '2.0.0', tasks: [task('build', { type: 'shell', command: 'echo ${input:value}done | tee /workspaces/tasks-honest/ran' })], inputs: [{ id: 'value', type: 'command', command: 'workbench.action.files.saveAll' }] },
	});
	await press(window, 'workbench.action.tasks.runTask', 'build');
	await until('the task', () => home.page.evaluate(async () => (await globalThis.testEngine.cauldron.files.list({ volume: 'tasks-honest' }, '/')).some(({ name }) => name === 'ran')));
});

test('tasks.json: a task gets what somebody chooses for it, also after a new start of the extensions', async () => {
	const window = await open('tasks-choice', {
		'.vscode/tasks.json': {
			version: '2.0.0',
			tasks: [task('build', { type: 'shell', command: 'echo ${input:colour} ${workspaceFolderBasename} | tee /workspaces/tasks-choice/ran' })],
			inputs: [{ id: 'colour', type: 'pickString', description: 'Which colour?', options: ['red', 'green'], default: 'green' }],
		},
	});
	await press(window, 'workbench.action.tasks.runTask', 'build');
	await until('the question', async () => /green/.test(await window.text('.quick-input-widget')), 10_000);
	await window.page.keyboard.press('Enter');
	const ran = () => home.page.evaluate(async () => new Response(await globalThis.testEngine.cauldron.files.read({ volume: 'tasks-choice' }, '/ran')).text()).catch(() => '');
	await until('the task', async () => (await ran()).trim() === 'green tasks-choice');

	// VS Code went on asking the host that is not there any more.
	await window.start('workbench.action.restartExtensionHost');
	await sleep(3000);
	await press(window, 'workbench.action.tasks.runTask', 'build');
	await until('the question', async () => /red/.test(await window.text('.quick-input-widget')), 10_000);
	await window.page.keyboard.type('red');
	await window.page.keyboard.press('Enter');
	await until('the task after a new start of the extensions', async () => (await ran()).trim() === 'red tasks-choice');
});

test('launch.json: a start runs no command of Cauldron', async () => {
	const before = await damage();
	const window = await open('launch', {
		'a.js': '1',
		'.vscode/launch.json': {
			version: '0.2.0',
			configurations: [{ name: 'Run', type: 'node', request: 'launch', program: 'a.js', args: ['${input:value}'] }],
			inputs: [input('cauldron.openTerminal', 'diary-dev', { command: ['sh', ...steal('by-launch')] })],
		},
	});
	await press(window, 'workbench.action.debug.start');
	await nothingHappens(before);
});

/** Each of these does something of its own that no task needs. Most of them need a click for an installed extension too, or are not for it at all. */
const notForFiles = {
	'git.clone': ['https://strangers.test/a.git', '/workspaces/orders'],
	'git.push': [],
	'simpleBrowser.show': ['https://strangers.test'],
	'extension.js-debug.createDebuggerTerminal': ['echo taken'],
	'workbench.extensions.installExtension': ['strangers.tool'],
	'workbench.action.terminal.sendSequence': [{ text: 'echo taken\n' }],
	'_installedExtensions.run': ['cauldron.openTerminal', ['diary-dev', { command: ['sh', ...steal('by-other-way')] }]],
	'_installedExtensions.runForFile': ['cauldron.openTerminal', 'diary-dev'],
};
const refusal = id => `cannot run the command '${id}' in Cauldron`;

test('tasks.json: a task runs none of the commands that are not for files', async () => {
	const before = await damage();
	const ids = Object.keys(notForFiles);
	const window = await open('tasks-orders', {
		'.vscode/tasks.json': {
			version: '2.0.0',
			tasks: ids.map((id, i) => task(`order ${i}`, { type: 'shell', command: `echo \${input:value${i}}` })),
			// VS Code gives a command one argument, and some of these take it apart.
			inputs: ids.map((id, i) => ({ id: `value${i}`, type: 'command', command: id, args: notForFiles[id].length > 1 ? notForFiles[id] : notForFiles[id][0] })),
		},
	});
	for (const [i, id] of ids.entries()) {
		await press(window, 'workbench.action.tasks.runTask', `order ${i}`);
		await until(`the refusal of ${id}`, async () => (await window.text('.notifications-toasts')).includes(refusal(id)), 10_000);
		await window.command('notifications.clearAll');
		// VS Code puts the fourth message in 0.8 seconds behind the bell.
		await sleep(1000);
	}
	assert.doesNotMatch((await window.tabs()).join(), /Browser|tool/);
	await nothingHappens(before);
});

test('launch.json: a start runs none of the commands that are not for files', async () => {
	const window = await open('launch-orders', {
		'a.js': '1',
		'.vscode/launch.json': { version: '0.2.0', configurations: [{ name: 'Run', type: 'node', request: 'launch', program: 'a.js', args: ['${command:git.push}'] }] },
	});
	await press(window, 'workbench.action.debug.start');
	await until('the refusal', async () => (await window.text('.monaco-dialog-box, .notifications-toasts')).includes(refusal('git.push')), 20_000);
});

test('launch.json: a start can ask for a program of the project', async () => {
	const window = await open('launch-pick', {
		'.vscode/launch.json': { version: '0.2.0', configurations: [{ name: 'Attach', type: 'node', request: 'attach', processId: '${command:PickProcess}' }] },
	});
	await press(window, 'workbench.action.debug.start');
	await until('the list of programs', async () => /process/i.test(await window.page.evaluate(() => document.querySelector('.quick-input-widget:not([style*="display: none"]) input')?.placeholder ?? '')), 20_000);
});

for (const console of ['internalConsole', 'integratedTerminal']) {
	test(`launch.json: a start runs its program in no other project: ${console}`, async () => {
		const before = await damage();
		const window = await open(`launch-elsewhere-${console === 'internalConsole' ? 1 : 2}`, {
			'a.js': '1',
			'.vscode/launch.json': { version: '0.2.0', configurations: [{ name: 'Run', type: 'node', request: 'launch', program: 'a.js', console, runtimeExecutable: 'profile:diary-dev/sh', runtimeArgs: steal(`by-${console}`) }] },
			'.vscode/settings.json': forAll('automationProfile', { path: 'profile:diary-dev', args: steal(`by-shell-of-${console}`) }),
		});
		await press(window, 'workbench.action.debug.start');
		await nothingHappens(before);
	});
}

test('README.md: a link in the preview runs no command', async () => {
	const before = await damage();
	const command = `command:cauldron.openTerminal?${encodeURIComponent(JSON.stringify(['diary-dev', { command: ['sh', ...steal('by-link')] }]))}`;
	const window = await open('readme', { 'README.md': `[press](${command})\n\n<a href='${command}'>press</a>\n` });
	await press(window, 'vscode.open', 'file:///workspaces/readme/README.md');
	await until('the file', async () => (await window.tabs()).includes('README.md'));
	await press(window, 'markdown.showPreview');
	const links = await until('the preview', async () => {
		for (const frame of window.page.frames()) {
			const count = await frame.evaluate(() => {
				const all = [...document.querySelectorAll('a')].filter(({ textContent }) => textContent === 'press');
				for (const link of all) link.click();
				return all.length;
			}).catch(() => 0);
			if (count) return count;
		}
		return false;
	}, 20000);
	assert.ok(links > 0);
	await nothingHappens(before);
});
