// `code FILE` (and -g, --diff, --wait, -, outside-project files, and non-editor error) from terminals in a project.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

const files = {
	'.cauldron': 'dev:\n  image: alpine/git:v2.47.2\n',
	'src/db.ts': 'line 1\nline 2\nline 3 here\nline 4\n',
	'a.txt': 'alpha\n',
	'b.txt': 'beta\n',
};

let home;
let shop;

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files);
	// Wait until container-tools has started editor-link and exposed the socket inside the container.
	await until('editor-link socket', async () => {
		const out = await home.exec('shop-dev', 'ls /tmp/cauldron-*.sock 2>/dev/null || true');
		return out.trim().length > 0;
	}, 60_000);
});

after(async () => {
	await home?.close().catch(() => {});
});

/** Runs a shell command inside shop-dev with CAULDRON_EDITOR pointed at the active editor-link socket. */
async function runInTerminal(script, { withEditor = true, cwd = '/workspaces/shop' } = {}) {
	const prefix = withEditor
		? 'sock=$(ls -t /tmp/cauldron-*.sock 2>/dev/null | head -n1); export CAULDRON_EDITOR="$sock";'
		: 'export CAULDRON_EDITOR="";';
	const out = await home.exec(
		'shop-dev',
		`cd ${JSON.stringify(cwd)} && ${prefix} export PATH="/opt/cauldron/starters:/opt/cauldron/bin:$PATH"; exec 2>&1; sh -c ${JSON.stringify(script)}; status=$?; printf "\\n__EXIT__%d\\n" "$status"`,
	);
	const match = /\n?__EXIT__(\d+)\s*$/.exec(out);
	const code = match ? match[1] : '?';
	const body = match ? out.slice(0, match.index) : out;
	return `${code}\n${body}`;
}

function startInTerminal(script, cwd = '/workspaces/shop') {
	return runInTerminal(script, { withEditor: true, cwd });
}

const activeTabName = () => shop.text('.editor-group-container.active .tab.active .label-name');

test('code opens project files, -g jumps to line, and /etc/hosts opens outside the project', async () => {
	const r1 = await runInTerminal('code src/db.ts');
	assert.ok(r1.startsWith('0\n'), r1);
	await until('db.ts opens', async () => (await activeTabName()) === 'db.ts', 15_000);

	const r2 = await runInTerminal('code -g src/db.ts:3:5');
	assert.ok(r2.startsWith('0\n'), r2);
	await until('cursor at Ln 3, Col 5', async () => (await shop.text('#status\\.editor\\.selection')).includes('Ln 3, Col 5'), 15_000);

	const r3 = await runInTerminal('code /etc/hosts');
	assert.ok(r3.startsWith('0\n'), r3);
	await until('/etc/hosts opens', async () => (await activeTabName()) === 'hosts', 15_000);
});

test('code --diff and code - (stdin) open tabs in the editor', async () => {
	const rDiff = await runInTerminal('code --diff a.txt b.txt');
	assert.ok(rDiff.startsWith('0\n'), rDiff);
	await until('diff tab opens', async () => (await activeTabName()).includes('a.txt') && (await activeTabName()).includes('b.txt'), 15_000);

	const rStdin = await runInTerminal('printf "hello from stdin\\n" | code -');
	assert.ok(rStdin.startsWith('0\n'), rStdin);
	await until('stdin tab shows text', async () => (await shop.text('.editor-instance .view-lines')).includes('hello from stdin'), 15_000);
	await shop.command('workbench.action.revertAndCloseActiveEditor');
});

test('code --wait blocks until the tab closes (including unsaved) and works as GIT_EDITOR', async () => {
	let done = false;
	const waiting = startInTerminal('code --wait a.txt').then((res) => { done = true; return res; });
	await until('a.txt opens for --wait', async () => (await activeTabName()) === 'a.txt', 15_000);
	await sleep(800);
	assert.equal(done, false, 'code --wait must still be waiting while a.txt is open');
	await shop.command('workbench.action.closeActiveEditor');
	const res = await waiting;
	assert.ok(res.startsWith('0\n'), res);

	// GIT_EDITOR="code --wait" git commit
	const initRes = await runInTerminal('git init -q && git config user.name test && git config user.email t@t && git add a.txt');
	assert.ok(initRes.startsWith('0\n'), initRes);
	const committing = startInTerminal('GIT_EDITOR="code --wait" git commit');
	await until('COMMIT_EDITMSG opens', async () => (await activeTabName()) === 'COMMIT_EDITMSG', 20_000);
	await shop.page.click('.editor-instance .view-lines');
	await shop.page.keyboard.type('commit via code --wait');
	await shop.command('workbench.action.files.save');
	await sleep(300);
	await shop.command('workbench.action.closeActiveEditor');
	const commitRes = await committing;
	assert.ok(commitRes.startsWith('0\n'), commitRes);
	const logRes = await runInTerminal('git log -1 --pretty=%s');
	assert.match(logRes, /^0\ncommit via code --wait/);
});

test('code outside an editor terminal fails with one clear error line', async () => {
	const res = await runInTerminal('code a.txt', { withEditor: false });
	assert.ok(res.startsWith('1\n'), res);
	assert.match(res, /code: this terminal does not belong to an editor/);
});

test('Ctrl-C while code --wait waits ends with 130, and editor errors print one code: line with exit 1', async () => {
	await shop.command('workbench.action.closeAllEditors');
	await shop.command('workbench.action.terminal.focus');
	await shop.typeInTerminal('code --wait b.txt\r');
	await until('b.txt opens for --wait Ctrl-C', async () => (await activeTabName()) === 'b.txt', 15_000);
	await shop.command('workbench.action.terminal.focus');
	await shop.command('workbench.action.terminal.sendSequence', { text: '\x03' });
	await sleep(400);
	await shop.typeInTerminal('echo "WAIT_EXIT=$?"\r');
	await until('Ctrl-C ends code --wait with 130', async () => (await shop.terminal()).includes('WAIT_EXIT=130'), 15_000);
	await shop.command('workbench.action.closeAllEditors');

	// An error from the editor (e.g. a path through a regular file or a folder outside the project) comes back as one readable `code: ...` line with exit 1.
	for (const [cmd, expected] of [
		['code a.txt/child', /^code: cannot open a\.txt\/child: not a folder$/],
		['code /etc', /^code: \/etc is a folder outside this environment$/],
	]) {
		const errRes = await runInTerminal(cmd);
		assert.ok(errRes.startsWith('1\n'), `expected exit 1 for ${cmd}, got: ${errRes}`);
		const errLines = errRes.slice(2).trim().split('\n').filter(Boolean);
		assert.equal(errLines.length, 1, `expected one error line for ${cmd}, got: ${JSON.stringify(errLines)}`);
		assert.match(errLines[0], expected);
	}
});

test('code typed in an interactive terminal opens -g, -d, stdin, and --wait (taken over from 38d484478)', async () => {
	await shop.command('workbench.action.closeAllEditors');
	await shop.command('workbench.action.terminal.focus');
	await shop.typeInTerminal('code -g src/db.ts:3:5\r');
	await until('interactive terminal opens db.ts at Ln 3, Col 5', async () =>
		(await activeTabName()) === 'db.ts' && (await shop.text('#status\\.editor\\.selection')).includes('Ln 3, Col 5'), 15_000);

	await shop.command('workbench.action.terminal.focus');
	await shop.typeInTerminal('code -d a.txt b.txt\r');
	await until('interactive diff opens', async () =>
		(await activeTabName()).includes('a.txt') && (await activeTabName()).includes('b.txt'), 15_000);

	await shop.command('workbench.action.terminal.focus');
	await shop.typeInTerminal('printf "from pipe\\n" | code -\r');
	await until('interactive stdin opens', async () => (await shop.text('.editor-instance .view-lines')).includes('from pipe'), 15_000);
	await shop.command('workbench.action.revertAndCloseActiveEditor');

	await shop.command('workbench.action.closeAllEditors');
	await home.exec('shop-dev', 'rm -f /tmp/code-wait-done');
	await shop.command('workbench.action.terminal.focus');
	await shop.typeInTerminal('code -w a.txt && touch /tmp/code-wait-done\r');
	await until('a.txt opens for interactive --wait', async () => (await activeTabName()) === 'a.txt', 15_000);
	await sleep(600);
	assert.equal((await home.exec('shop-dev', 'test -f /tmp/code-wait-done && echo yes || echo no')).trim(), 'no');
	await shop.command('workbench.action.closeActiveEditor');
	await until('interactive --wait finishes after tab closes', async () =>
		(await home.exec('shop-dev', 'test -f /tmp/code-wait-done && echo yes || echo no')).trim() === 'yes', 15_000);
});
