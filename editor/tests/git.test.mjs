// A working day with Source Control. It is VS Code's own, and `git` runs in the container of the window. The Git
// server is in another container. Build the page first: npm run build:page
//
// The tests build on each other, as the hours of a day do.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openPage, until } from './harness.mjs';
import * as nextTo from './next-to.mjs';

const PATIENCE = 180_000;
/** It has Git, and Perl for the server. */
const IMAGE = 'alpine/git:v2.47.2';
const FOLDER = '/workspaces/shop';

let home, shop;
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		throw error;
	}
});

const inShop = async script => (await home.exec('shop-dev', `cd ${FOLDER} && ${script}`)).trim();
const onServer = async script => (await home.exec('gitserver', script)).trim();

before(async () => {
	home = await openPage({ address: '', ...nextTo.options });
	await home.exec('', '').catch(() => {});
	await home.page.evaluate(() => globalThis.testEngine.docker.networks.create({ Name: 'work' }));
	const start = (name, options) => home.run(name, { image: IMAGE, options: `--network work --entrypoint sleep ${options}`, command: '100000', ms: PATIENCE });
	await start('gitserver', '');
	await start('shop-dev', `--label cauldron.environment=shop --label cauldron.environment.folder=${FOLDER} -v shop:/workspaces`);
	for (const name of ['gitserver', 'shop-dev']) await until(`${name} to run`, () => home.exec(name, 'echo yes'), PATIENCE);

	const script = readFileSync(path.join(import.meta.dirname, 'git-server.pl')).toString('base64');
	await onServer(`echo ${script} | base64 -d > /git-server.pl
		git config --global safe.directory '*'; git config --global user.name Bob; git config --global user.email bob@example.com
		git init -q --bare -b main /srv/acme/shop.git && git clone -q /srv/acme/shop.git /bob && cd /bob && mkdir src
		seq 1 40 | sed 's/^/line /' > src/list.txt; echo '# Shop' > README.md; printf 'node_modules\\n*.log\\n' > .gitignore
		git add . && git commit -qm 'First version' && echo 'A shop.' >> README.md && git commit -qam 'Say what it is' && git push -q origin main
		git clone -q --bare /srv/acme/shop.git /srv/acme/tools.git`);
	await onServer('(perl /git-server.pl 3000 /srv ada:secret > /var/log/git-server.log 2>&1 &) && until grep -q Listening /var/log/git-server.log; do sleep 0.1; done');
	// The login is there already. How somebody signs in is a matter of extension/logins.
	await home.exec('shop-dev', `git config --global credential.helper store; echo http://ada:secret@gitserver:3000 > ~/.git-credentials
		git clone -q http://gitserver:3000/acme/shop.git ${FOLDER}`);

	shop = await home.openWindow('?environment=shop');
	await nextTo.installNextTo(home, shop, 'shop-dev');
	shop.start('workbench.view.scm');
});
after(async () => {
	await home?.close();
	nextTo.close();
});

/** What Source Control shows: changes and the graph. */
const sourceControl = async () => {
	await nextTo.showSourceControl(shop);
	return shop.text('.scm-view .monaco-list-row');
};
const statusBar = () => shop.text('.statusbar');
const lines = () => shop.text('.editor-instance .view-line');
const shows = (what, ms = 10_000) => until(`"${what}" in Source Control`, async () => (await sourceControl()).includes(what), ms);
const hides = (what, ms = 10_000) => until(`"${what}" to go from Source Control`, async () => !(await sourceControl()).includes(what), ms);
const openFile = file => shop.page.evaluate(file => { globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(file)); }, `${FOLDER}/${file}`);

/** The button that VS Code shows in the corner of a tab. */
const IN_TAB = '.editor-instance .action-item.primary .action-label';

const BOX = '.quick-input-widget:not([style*="display: none"])';

/** Writes into the box at the top of the window. */
async function answer(text) {
	await until('the box at the top', () => shop.page.evaluate(box => document.activeElement?.closest(box) && !document.activeElement.value, BOX));
	await shop.page.keyboard.type(text);
	await shop.page.keyboard.press('Enter');
}

/** Finds an entry in the list at the top of the window. */
async function choose(text) {
	/** Without their icons, which are letters, too. */
	const names = async rows => (await shop.text(`${BOX} .quick-input-list ${rows} .label-name`)).split('\n').map(name => name.replace(/^\P{ASCII}?\s*/u, ''));
	await until(`the list with "${text}"`, async () => (await names('')).includes(text));
	await shop.page.keyboard.type(text);
	await until('it in front', async () => (await names('.focused'))[0] === text);
	await shop.page.keyboard.press('Enter');
}

/** Clicks what somebody sees with this text. */
const click = (selector, text) => until(`"${text}" to click`, async () => {
	for (const element of await shop.page.$$(selector)) {
		if (await element.evaluate((e, text) => e.checkVisibility() && e.textContent.includes(text), text)) {
			// VS Code moves the buttons over the editor to their corner after it has opened. On a busy PC, the mouse misses them.
			await (selector === IN_TAB ? element.evaluate(button => button.click()) : element.click());
			return true;
		}
	}
});

test('shows the history of the project', async () => {
	await shows('Say what it is', 60_000);
	assert.match(await statusBar(), /main/);
});

test('clones another repository into the folder next to it', async () => {
	await shop.start('git.clone');
	await until('the box at the top', () => shop.page.evaluate(box => document.activeElement?.closest(box), BOX));
	await shop.page.keyboard.type('http://gitserver:3000/acme/tools.git');
	await until('the entry for it', async () => (await shop.text(`${BOX} .quick-input-list .monaco-list-row`)).includes('tools.git'));
	await shop.page.keyboard.press('Enter');
	await until('the question where', async () => (await shop.text(`${BOX} .quick-input-title`)).includes('Choose a folder'));
	await until('the folder', () => shop.page.$eval(`${BOX} .quick-input-box input`, input => input.value === '/workspaces/'));
	await shop.page.keyboard.press('Enter');
	await shop.clickInDialog('Cancel');
	assert.equal(await inShop('cd ../tools && git log --oneline | wc -l'), '2');
});

test('makes a branch', async () => {
	await shop.start('git.branch');
	await answer('words');
	await until('the branch', async () => await inShop('git branch --show-current') === 'words');
	await until('its name in the status bar', async () => (await statusBar()).includes('words'));
});

test('shows what somebody has changed as soon as it is saved', async () => {
	await openFile('src/list.txt');
	await until('the file', async () => (await lines()).includes('line 3'));
	await shop.page.click('.editor-instance .view-lines');
	await shop.command('cursorTop');
	await shop.command('cursorMove', { to: 'down', value: 2 });
	await shop.command('cursorEnd');
	await shop.page.keyboard.press('Backspace');
	await shop.page.keyboard.type('three');
	await shop.goToEnd();
	await shop.page.keyboard.type('the end');
	await shop.save();
	await shows('list.txt', nextTo.SOON);
	await until('a mark at the edge', () => shop.page.$('[class*="dirty-diff-"]'));
});

test('stages one of two changes', async () => {
	await click('.scm-view .monaco-list-row', 'list.txt');
	const after = '.monaco-diff-editor .modified';
	await until('the comparison', async () => (await shop.text(`${after} .view-line`)).includes('line three') && await shop.page.$(`${after} .line-insert`));
	await shop.page.click(`${after} .view-lines`);
	await shop.command('cursorTop');
	await shop.command('cursorMove', { to: 'down', value: 2 });
	await shop.command('git.stageSelectedRanges');
	await shows('Staged Changes');
	const changes = options => inShop(`git diff -U0 ${options} | grep '^[+-][^+-]'`);
	assert.equal(await changes('--cached'), '-line 3\n+line three');
	assert.equal(await changes(''), '+the end');
});

test('asks who makes the commits, and commits only what is staged', async () => {
	await shop.page.click('.scm-view .scm-input .view-lines');
	await shop.page.keyboard.type('Write three in words');
	await click('.scm-view .monaco-button', 'Commit');
	await answer('Ada');
	await answer('ada@example.com');
	await until('the commit', async () => await inShop('git log -1 --format=%s') === 'Write three in words');
	await until('it in the graph', async () => /Write three in words\s*Ada/.test(await sourceControl()));
	assert.equal(await inShop('git status --porcelain'), 'M src/list.txt');
});

test('adds to the last commit, and opens its message in a tab', async () => {
	await shop.command('git.stageAll');
	await shop.start('git.commitStagedAmend');
	await until('the message', async () => (await shop.tabs()).includes('COMMIT_EDITMSG') && (await lines()).startsWith('Write three in words'));
	await shop.page.click('.editor-instance .view-lines');
	await shop.command('cursorTop');
	await shop.command('cursorEnd');
	await shop.page.keyboard.type(', and add the end');
	// Directly after the last word, which is not saved yet.
	await click(IN_TAB, 'Commit');
	await until('the words in the commit', async () => await inShop('git log -1 --format=%s') === 'Write three in words, and add the end');
	assert.equal(await inShop(`git show --format= -U0 | grep -c '^+[^+]'`), '2');
	assert.equal(await inShop('git rev-list --count HEAD'), '3');
	await hides('list.txt');
});

test('explains the lock of a Git that was interrupted, and removes it', async () => {
	// As after a tab was closed in the middle of a commit: the file is older than the container's start.
	await inShop("touch -d '2001-01-01 00:00' .git/index.lock && echo 'Open late.' >> README.md");
	await shows('README.md');
	await shop.start('git.stageAll');
	await until('the reason', async () => (await shop.text('.notifications-toasts')).includes('Git was interrupted'), 30_000);
	assert.equal(await inShop('git diff --cached --name-only'), '');
	await click('.notifications-toasts .monaco-button', 'Remove Lock');
	await until('the change to be staged', async () => await inShop('git diff --cached --name-only') === 'README.md', 30_000);
	assert.equal(await inShop('ls .git/*.lock 2> /dev/null || true'), '');
	await inShop('git reset -q && git checkout -q README.md');
	await hides('README.md');
});

test('publishes the branch', async () => {
	await click('.scm-view .monaco-button', 'Publish Branch');
	await until('it on the server', async () => (await onServer(`git -C /srv/acme/shop.git branch --format='%(refname:short)'`)).includes('words'), 30_000);
	await until('the way back', async () => await inShop('git rev-parse --abbrev-ref words@{upstream}') === 'origin/words');
});

test('follows what somebody does in the terminal, and puts it aside', async () => {
	await inShop('echo "half done" >> README.md');
	await shows('README.md', nextTo.SOON);
	await shop.start('git.stash');
	await answer('Half done');
	await hides('README.md', nextTo.SOON);
	assert.match(await inShop('git stash list'), /Half done/);
	await shop.start('git.stashPopLatest');
	await shows('README.md');
	await inShop('git checkout -q README.md');
	await hides('README.md', nextTo.SOON);
});

test('goes to another branch', async () => {
	await shop.start('git.checkout');
	await choose('main');
	await until('it', async () => await inShop('git branch --show-current') === 'main');
	await until('its name in the status bar', async () => /main/.test(await statusBar()));
});

test('gets what somebody else has done', async () => {
	await onServer(`cd /bob && sed -i 's/^line 3$/line 3 (three)/' src/list.txt && echo 'Open every day.' >> README.md && git commit -qam 'Explain three' && git push -q origin main`);
	await openFile('README.md');
	await until('the file', async () => (await lines()).includes('A shop.'));
	await shop.start('git.fetch');
	await until('the number of new commits', async () => /1↓/.test(await statusBar()), 30_000);
	await shop.start('git.pull');
	await until('the new line in the editor', async () => (await lines()).includes('Open every day.'), 30_000);
	assert.equal(await inShop('git log -1 --format=%s'), 'Explain three');
});

test('says what is in conflict, and solves it in the merge editor', async () => {
	await shop.start('git.merge');
	await choose('words');
	await shows('Merge Changes', 30_000);
	await click('.scm-view .monaco-list-row', 'list.txt');
	await click(IN_TAB, 'Resolve in Merge Editor');
	await until('both sides', async () => (await shop.text('.merge-editor .view-line')).includes('line three'));
	await click('.merge-editor a', 'Accept Incoming');
	await until('no conflict to be left', async () => (await shop.text('.merge-editor')).includes('0 Conflicts Remaining'));
	await click(IN_TAB, 'Complete Merge');
	await until('it to be solved', async () => await inShop('git diff --name-only --diff-filter=U') === '');
	assert.equal(await inShop('sed -n 3p src/list.txt'), 'line three');
	await hides('Merge Changes');
});

test('commits the merge with the words of Git', async () => {
	await click('.scm-view .monaco-button', 'Continue');
	await until('a commit with two parents', async () => (await inShop('git log -1 --format=%p')).includes(' '));
	assert.equal(await inShop('git log -1 --format=%s'), `Merge branch 'words'`);
	await shows(`Merge branch 'words'`);
});

test('pushes', async () => {
	await shop.start('git.push');
	await until('it on the server', async () => (await onServer('git -C /srv/acme/shop.git log -1 --format=%s main')).startsWith('Merge branch'), 30_000);
	await until('nothing to be left', async () => !/\d↑/.test(await statusBar()));
});

test('puts a branch on top of another one', async () => {
	await inShop('git checkout -q -b more HEAD~1 && echo more > more.txt && git add . && git commit -qm More');
	await until('the branch in the status bar', async () => /more/.test(await statusBar()), nextTo.SOON);
	await shop.start('git.rebase');
	await choose('main');
	await until('its new place', async () => (await inShop('git log --format=%s -2')).startsWith('More\nMerge branch'), 20_000);
});

test('takes a commit back, and throws its file away', async () => {
	await shop.start('git.undoCommit');
	await until('it to be staged again', async () => await inShop('git status --porcelain') === 'A  more.txt');
	await shop.start('git.unstageAll');
	await until('it not to be staged', async () => await inShop('git status --porcelain') === '?? more.txt');
	await shows('more.txt');
	await shop.start('git.cleanAll');
	await shop.clickInDialog('Delete File');
	await until('it to be gone', async () => await inShop('git status --porcelain') === '');
	await hides('more.txt');
});

test('says who has written a line, and has the history of a file', async () => {
	await openFile('src/list.txt');
	await until('the file', async () => (await lines()).includes('the end'));
	await shop.page.click('.editor-instance .view-lines');
	await until('a name in the status bar', async () => /(Ada|Bob)( \(|, )/.test(await statusBar()));
	await shop.start('timeline.focus');
	await until('the commit in the timeline', async () => (await shop.text('.timeline-tree-view .monaco-list-row')).includes('Write three in words'));
});
