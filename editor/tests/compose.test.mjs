// Compose files in the page that people open: what is wrong with them, and the buttons above the services. The
// engine reads them as in `cauldron compose`, and core/ has the tests for that. Its machine is a stand-in here.
// Build the page first: npm run build:page
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openPage, until } from './harness.mjs';

let editor;
before(async () => {
	editor = await openPage();
	await editor.run('files', { options: '-v kitchen:/files' });
	await editor.command('cauldron.openFiles', { volume: 'kitchen' });
	await until('the folder in the explorer', async () => (await editor.text('.explorer-folders-view .label-name')).includes('kitchen'));
});
after(() => editor?.close());

const PROJECT = `services:
  web:
    image: alpine:3.20.5
    command: sleep 1000
    ports: ["8080:80"]
    depends_on: [db]
    stop_grace_period: 0s
  db:
    image: alpine:3.20.5
    command: sleep 1000
    stop_grace_period: 0s
`;

/** Without the spaces that the editor adds when somebody types several lines. */
const paste = text => editor.page.evaluate(text => {
	const clipboardData = new DataTransfer();
	clipboardData.setData('text/plain', text);
	document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);

/** Creates a file in the explorer, without saving its text. */
async function create(name, text) {
	await editor.start('explorer.newFile');
	await until('the field for its name', () => editor.page.$('.explorer-folders-view .monaco-inputbox input'));
	await editor.page.keyboard.type(`${name}\n`);
	await until('the file', async () => await editor.text('.tab.active .label-name') === name);
	await paste(text);
}

/** The buttons above the lines, from top to bottom. */
const buttons = () => editor.page.evaluateHandle(() => [...document.querySelectorAll('.codelens-decoration')]
	.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
	.map(line => [...line.querySelectorAll('a')]));

const hasButtons = wanted => until(`the buttons ${JSON.stringify(wanted)}`, async () => {
	const found = await (await buttons()).evaluate(lines => JSON.stringify(lines.map(line => line.map(a => a.textContent.trim()))));
	if (found !== JSON.stringify(wanted)) throw new Error(found);
	return true;
});

/** `line` only counts the lines that have buttons. */
async function click(text, line = 0) {
	const button = await until(`the button ${text}`, async () =>
		(await (await buttons()).evaluateHandle((lines, line, text) => lines[line]?.find(a => a.textContent.trim() === text), line, text)).asElement());
	await button.click();
}

const groups = () => editor.page.$$eval('.editor-group-container', all => all.map(group => [...group.querySelectorAll('.tab .label-name')].map(label => label.textContent)));

const RUNS = ['Logs', 'Terminal', 'Restart'];

test('says what is wrong with a file while somebody types', async () => {
	await create('compose.yaml', PROJECT.replace('command', 'comand'));
	await until('the mistake', () => editor.page.$('.squiggly-error'));
	await editor.command('workbench.actions.view.problems');
	await until('the reason', async () => (await editor.text('.markers-panel .monaco-list-row')).includes("did you mean 'command'?"));
	await editor.command('workbench.action.closePanel');

	await editor.command('workbench.action.focusActiveEditorGroup');
	await editor.command('editor.action.marker.next');
	await editor.command('editor.action.autoFix');
	await until('no mistake', async () => !await editor.page.$('.squiggly-error'));
	assert.doesNotMatch(await editor.text('.view-lines'), /comand/);
});

test('starts a project, and shows its page next to the file', async () => {
	await hasButtons([['Start'], ['Start'], ['Start']]);
	await click('Start');
	await hasButtons([['Apply Changes', 'Stop', 'Remove…'], [...RUNS, 'localhost:8080'], RUNS]);
	const [left, right] = await groups();
	assert.ok(left.includes('compose.yaml'));
	assert.equal(right?.length, 1, `only the preview is beside it: ${right}`);
	assert.ok(await editor.page.evaluate(() => !!document.activeElement.closest('.editor-group-container .monaco-editor')), 'somebody can go on typing');
});

test('stops a project and removes it, after a question', async () => {
	await click('Stop');
	await hasButtons([['Start', 'Remove…'], ['Start', 'Exited with 137'], ['Start', 'Exited with 137']]);
	await editor.start('cauldron.removeProject');
	await editor.clickInDialog('Remove');
	await hasButtons([['Start'], ['Start'], ['Start']]);
});

test('starts a single service', async () => {
	await click('Start', 2);
	await hasButtons([['Apply Changes', 'Stop', 'Remove…'], ['Start'], RUNS]);
});

test('helps to write another service', async () => {
	const accept = async (typed, wanted) => {
		await editor.page.keyboard.type(typed);
		await until(`the suggestion ${wanted}`, async () => (await editor.text('.suggest-widget .monaco-list-row.focused .label-name')) === wanted);
		await editor.page.keyboard.press('Enter');
	};
	await editor.page.click('.view-lines');
	await editor.goToEnd();
	await editor.page.keyboard.type('  cache:\n');
	await accept('ima', 'image');
	await accept('ngi', 'nginx');
	await until('the text', async () => (await editor.text('.view-lines')).endsWith('  cache:    image: nginx'));
});
