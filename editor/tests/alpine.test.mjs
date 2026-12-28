// The programs of an extension fit the container: see `isMusl` in overlay/src/vs/code/browser/installedExtensions/packs.ts.
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const says = text => `exports.activate = () => { require('vscode').window.showInformationMessage(${JSON.stringify(text)}); };\n`;
const more = { activationEvents: ['*'], __target: 'linux-arm64' };
const both = make('both', more, says('made for Debian'));
fs.copyFileSync(make('both-for-alpine', { ...more, publisher: 'by-both', name: 'both' }, says('made for Alpine')), both.replace(/\.vsix$/, '@alpine-arm64.vsix'));
const one = make('one', more, says('made for all'));
/** Alpine only has `sh`, for which VS Code has no rule how to write arguments. */
const writes = text => ['printf', ['%s', text, '>', '/tmp/written']];
const [command, args] = writes('of the project');
const tasks = { version: '2.0.0', tasks: [{ label: 'write', type: 'shell', command, args }] };
const task = make('task', more, `const { ShellExecution, Task, tasks, workspace } = require('vscode');
exports.activate = () => {
	const line = new ShellExecution(...${JSON.stringify(writes('of an extension'))});
	return tasks.executeTask(new Task({ type: 'shell' }, workspace.workspaceFolders[0], 'write', 'by-task', line));
};
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([both, one, task]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, { '.cauldron': 'dev:\n  image: alpine:3.20.5\n', '.vscode/tasks.json': JSON.stringify(tasks) });
});
after(async () => {
	await home?.close();
	store?.close();
});
const reads = text => until(text, async () => (await shop.text('.notifications-toasts')).includes(text), 60_000);

/** The space only arrives if the arguments are quoted. */
const written = text => until(`${text} in the file`, async () => (await home.exec('shop-dev', 'cat /tmp/written 2>&1; true')).trim() === text, 30_000);

test('a task of the project gets its arguments', async () => {
	await shop.start('workbench.action.tasks.runTask', 'write');
	await written('of the project');
});

test('on Alpine, an extension comes in its build for Alpine', async () => {
	await store.install(shop, both);
	await reads('made for Alpine');
});

test('without such a build, it comes in the one for Linux', async () => {
	await store.install(shop, one);
	await reads('made for all');
});

test('an extension starts a task with arguments', async () => {
	await store.install(shop, task);
	await written('of an extension');
});
