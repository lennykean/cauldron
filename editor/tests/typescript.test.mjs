// TypeScript in a window that works in a container. The project looks as pnpm leaves it: packages are links into a store
// at the top, and the opened folder needs files from outside of it. There is no Node in this container.
// It uses the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DockerClient, MessageConnection, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { portOf } from '../../tests/story/engine.ts';
import { openPage, sleep, until } from './harness.mjs';

const PATIENCE = 180_000;
const root = '/workspaces/shop';
const folder = `${root}/apps/web`;
const store = `${root}/node_modules/.pnpm`;

const files = {
	[`${root}/tsconfig.base.json`]: { compilerOptions: { target: 'es2023', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, allowImportingTsExtensions: true } },
	[`${root}/packages/shared/package.json`]: { name: '@shop/shared', exports: './src/index.ts' },
	[`${root}/packages/shared/src/index.ts`]: `import { money, type Money } from 'money';\nexport interface Item { name: string; price: Money }\nexport const total = (items: Item[]): Money => money(items.length);\n`,
	[`${store}/money@1.0.0/node_modules/money/package.json`]: { name: 'money', version: '1.0.0', types: './index.d.ts' },
	[`${store}/money@1.0.0/node_modules/money/index.d.ts`]: `import type { Digits } from 'digits';\nexport interface Money { amount: Digits; currency: string }\nexport declare function money(amount: number): Money;\n`,
	[`${store}/digits@1.0.0/node_modules/digits/package.json`]: { name: 'digits', version: '1.0.0', types: './index.d.ts' },
	[`${store}/digits@1.0.0/node_modules/digits/index.d.ts`]: `export type Digits = string & { readonly digits: true };\n`,
	[`${folder}/tsconfig.json`]: { extends: '../../tsconfig.base.json', compilerOptions: { paths: { '@/*': ['./src/*'] } }, include: ['src'] },
	[`${folder}/src/lib/format.ts`]: `import type { Item } from '@shop/shared';\nexport const format = (item: Item): string => item.name;\n`,
	[`${folder}/src/app.ts`]: `import { total, type Item } from '@shop/shared';\nimport { format } from '@/lib/format';\n\nconst items: Item[] = [];\nexport const sum = total(items);\nexport const names = items.map(format);\nexport const amount = sum.amount.toUpperCase();\n`,
	[`${folder}/src/late.ts`]: `import { late } from 'late';\nexport const text: string = late;\n`,
};
const links = {
	[`${folder}/node_modules/@shop/shared`]: '../../../../packages/shared',
	[`${root}/packages/shared/node_modules/money`]: '../../../node_modules/.pnpm/money@1.0.0/node_modules/money',
	[`${store}/money@1.0.0/node_modules/digits`]: '../../digits@1.0.0/node_modules/digits',
};
const parent = path => path.slice(0, path.lastIndexOf('/'));

let home, web, docker, port;

async function run(script) {
	const { Id } = await docker.exec.create('shop-dev', { Cmd: ['sh', '-ec', script], AttachStdout: true, AttachStderr: true });
	const { output } = await docker.exec.start(Id);
	const all = await Array.fromAsync(output);
	assert.equal((await docker.exec.inspect(Id)).ExitCode, 0, all.map(({ data }) => new TextDecoder().decode(data)).join(''));
}

before(async () => {
	home = await openPage({ address: '' });
	await home.run('shop-dev', { options: `--label cauldron.environment=shop --label cauldron.environment.folder=${folder} -v shop:${root}`, ms: PATIENCE });
	await until('it to run', async () => /shop-dev\s*running/.test(await home.trees()), PATIENCE);
	port = await portOf(home.page);
	docker = new DockerClient(new MessageConnection(messagePortChannel(port)));
	await run([
		...Object.entries(files).map(([path, content]) => `mkdir -p ${parent(path)}; echo ${Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)).toString('base64')} | base64 -d > ${path}`),
		...Object.entries(links).map(([path, target]) => `mkdir -p ${parent(path)}; ln -s ${target} ${path}`),
	].join('\n'));
	web = await home.openWindow('?project=shop');
}, { timeout: 3 * PATIENCE });
after(async () => {
	port?.close();
	await home?.close();
});

const openFile = path => web.page.evaluate(path => globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(path)), path);
const lines = () => web.text('.editor-group-container.active .view-line');
const errors = () => web.page.$$eval('.editor-group-container.active .squiggly-error', all => all.length);
/** The text of what the pointer finds over a word. It is the first true answer of the server. */
const hover = word => until(`the types of ${word}`, async () => {
	const box = await web.page.evaluate(word => {
		for (const span of document.querySelectorAll('.editor-group-container.active .view-line span:not(:has(*))')) {
			const at = span.textContent.indexOf(word);
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(span.firstChild, at);
			range.setEnd(span.firstChild, at + word.length);
			const { x, y, width, height } = range.getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		}
	}, word);
	await web.page.mouse.move(0, 0);
	await web.page.mouse.move(box.x, box.y);
	await sleep(1200);
	const text = await web.text('.monaco-hover:not(.hidden) .hover-contents');
	return /loading/i.test(text) ? undefined : text;
}, 60_000);

test('finds packages through links, and files outside of the opened folder', { timeout: PATIENCE }, async () => {
	await openFile(`${folder}/src/app.ts`);
	await until('the text', async () => (await lines()).includes('toUpperCase'));
	const start = performance.now();
	// `Money` comes from a package that only `shared` has, and that one is a link out of the opened folder.
	assert.match(await hover('sum'), /const sum: Money/);
	console.log(`the first answer after ${Math.round(performance.now() - start)} ms`);
	await sleep(3000);
	assert.equal(await errors(), 0);
});

test('underlines what is wrong, and only that', { timeout: PATIENCE }, async () => {
	await web.page.click('.editor-group-container.active .view-lines');
	await web.goToEnd();
	await web.page.keyboard.type('export const wrong: number = sum.currency;');
	await until('the red line', async () => await errors() > 0, 30_000);
	await web.command('workbench.action.files.revert');
	await until('the text without it', async () => !(await lines()).includes('wrong'));
	await until('no red line', async () => await errors() === 0, 30_000);
});

test('completes the members of a type from a package', { timeout: PATIENCE }, async () => {
	await web.goToEnd();
	await web.page.keyboard.type('sum.');
	await until('the members', async () => /amount/.test(await web.text('.suggest-widget .monaco-list-row')) && /currency/.test(await web.text('.suggest-widget .monaco-list-row')), 30_000);
	await web.press('Escape');
	await web.command('workbench.action.files.revert');
});

test('goes to the definition of what every program has', { timeout: PATIENCE }, async () => {
	await openFile('/vscode/extensions/node_modules/typescript/lib/lib.es5.d.ts');
	await until('the types', async () => (await lines()).includes('Copyright'), 30_000);
});

test('notices a package that is installed later', { timeout: PATIENCE }, async () => {
	await openFile(`${folder}/src/late.ts`);
	await until('the red line', async () => await errors() > 0, 30_000);
	await run(`mkdir -p ${folder}/node_modules/late; cd ${folder}/node_modules/late; echo '{ "name": "late", "types": "index.d.ts" }' > package.json; echo 'export declare const late: string;' > index.d.ts`);
	await until('no red line', async () => await errors() === 0, 60_000);
});
