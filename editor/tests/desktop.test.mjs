// Unchanged extensions for VS Code on a desktop, in VS Code's own extension host, on our Node, in the page. Everything
// that they do with files and programs happens in the container of the project. On the real machine.
//
// tests/desktop.json says which extensions, and what somebody sees of each. ONLY=ID,ID chooses some of them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cacheDir } from '../../tools/cache.ts';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions, logs } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';

const FOLDER = '/workspaces/shop';
const PATIENCE = 120_000;
const CONTAINER = 'shop-dev';
const packOf = id => path.join(cacheDir, `compat/${id}.vsix`);
const only = process.env.ONLY?.split(',');
const { files, extensions } = JSON.parse(fs.readFileSync(new URL('desktop.json', import.meta.url), 'utf8'));
const chosen = extensions.filter(({ id }) => (only ? only.includes(id) : true) && fs.existsSync(packOf(id)));

let home, shop, desktop;
const { open } = hands(() => shop, FOLDER);
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `${name}.png`));

/** The memory of Chrome's processes, in MB: what macOS counts for each. */
function memory() {
	const all = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,args='], { encoding: 'utf8', maxBuffer: 2 ** 26 }).split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)?.slice(1)).filter(Boolean);
	const browser = String(home.browser.process().pid);
	return new Map(all.filter(([, parent, , args]) => parent === browser && args.includes('--type=renderer')).map(([pid, , rss]) => [pid, Math.round(rss / 1024)]));
}

before(async () => {
	desktop = await desktopExtensions(chosen.map(({ id }) => packOf(id)));
	const log = process.env.CHROME_LOG ? ['--enable-logging', `--log-file=${process.env.CHROME_LOG}`] : [];
	home = await openPage({ address: '', args: [...desktop.args, ...log], prepare: desktop.prepare });
	shop = await openProject(home, files);
	await until('the packages of the project', () => home.exec(CONTAINER, `test -e ${FOLDER}/node_modules/.package-lock.json`).then(() => true, () => false), PATIENCE);
});
after(async () => {
	await home?.close();
	desktop?.close();
});

for (const { id, file, selector, shows, run } of chosen) {
	test(`${id} works without a change`, { timeout: PATIENCE }, async () => {
		const seen = async () => new RegExp(shows).test(await shop.text(selector));
		try {
			if (file) await open(file);
			if (await seen()) throw new Error('Something else shows this already');
			const before = memory();
			const started = performance.now();
			await desktop.install(shop, packOf(id));
			if (run) await until('its command', () => shop.page.evaluate(run => globalThis.editor.commands.executeCommand(run).then(() => true, () => false), run), 20_000);
			await until(shows, seen, 40_000);
			console.log(`${id}: ${Math.round(performance.now() - started)} ms from the click to its effect`);
			await sleep(1500);
			console.log('memory', [...memory()].map(([pid, size]) => `${pid}: ${before.get(pid) ?? 0} -> ${size} MB`).join(', '));
			await picture(id);
		} catch (error) {
			await picture(`${id}-failed`);
			console.log(await logs(shop, CONTAINER));
			throw new Error(`${error.message}\n${await shop.text(selector)}\n${await shop.text('.notification-list-item-message')}`);
		}
	});
}
