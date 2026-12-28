// Run Task with what VS Code finds in a project by itself: the scripts of package.json, and TypeScript's builds. On the
// real machine.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

const FOLDER = '/workspaces/shop';
let home, shop;

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, {
		'.cauldron': 'dev:\n  image: node:24-alpine\n',
		'package.json': JSON.stringify({ name: 'shop', devDependencies: { typescript: '*' }, scripts: { greet: 'echo hello > greeting.txt' } }),
		'tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'out' }, files: ['a.ts'] }),
		'a.ts': 'export const a: number = 1;\n',
	});
});
after(() => home?.close());

const rows = () => shop.page.$$eval('.quick-input-widget .monaco-list-row', all => all.filter(row => row.checkVisibility()).map(row => row.textContent));
/** Writes into the list that is open, and takes what is left. */
async function choose(what) {
	await until(`the list for ${what}`, async () => (await rows()).some(row => row.includes(what)), 60_000);
	await shop.page.keyboard.type(what);
	await until(what, async () => (await rows())[0]?.includes(what));
	await sleep(300);
	await shop.page.keyboard.press('Enter');
}
async function runTask(kind, name) {
	void shop.command('workbench.action.tasks.runTask').catch(() => {});
	await choose(kind);
	await choose(name);
	// It asks where to look for errors, and "Continue without" is the first answer.
	await sleep(1500);
	if ((await rows()).length) await shop.page.keyboard.press('Enter');
}
const read = file => home.exec('shop-dev', `cat ${FOLDER}/${file}`).then(text => text.trim(), () => undefined);

/** With SHOTS=folder, a test that fails leaves a picture. */
const test = (name, work) => nodeTest(name, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		throw error;
	}
});

test('runs a script of package.json', async () => {
	await runTask('npm', 'greet');
	assert.equal(await until('what it has written', () => read('greeting.txt'), 60_000), 'hello');
});

test('builds with TypeScript', async () => {
	await until('the end of npm install', () => home.exec('shop-dev', `test -x ${FOLDER}/node_modules/.bin/tsc && echo yes`).catch(() => ''), 120_000);
	await runTask('typescript', 'tsc: build');
	assert.match(await until('what it has built', () => read('out/a.js'), 60_000), /a = 1/);
});
