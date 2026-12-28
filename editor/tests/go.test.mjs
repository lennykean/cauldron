// A Go project with the released Go extension, the whole way as a person goes it. Nothing in Cauldron knows Go here,
// except that the container gets gopls and dlv. On the real machine.
//
// The extension is .cache/compat/golang.Go.vsix with the folder golang.Go next to it, from Open VSX. Without it, this
// does nothing. The browser and all of it together take up to 5.7 GB: run it with a limit of 7000 MB.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { cacheDir } from '../../tools/cache.ts';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';

const FOLDER = '/workspaces/shop';
const pack = path.join(cacheDir, 'compat/golang.Go.vsix');
const options = { skip: !fs.existsSync(pack) && 'There is no Go extension', timeout: 600_000 };
const files = {
	'.cauldron': 'dev:\n  image: golang:1.27-alpine\n',
	'go.mod': 'module example.com/shop\n\ngo 1.27\n',
	'main.go': 'package main\n\nimport "fmt"\n\nfunc main() {\n\tsum := 0\n\tfor _, price := range []int{4, 16} {\n\t\tsum = Add(sum, price)\n\t}\n\tfmt.Println("Together", sum)\n}\n',
	'add.go': 'package main\n\n// Add puts a price on top.\nfunc Add(sum, price int) int {\n\ttotal := sum + price\n\treturn total\n}\n',
	'price.go': 'package main\n\nfunc double(price int) int {\nreturn   Add(price,price)\n}\n',
	'wait/main.go': 'package main\n\nimport "time"\n\nfunc main() {\n\tturns := 0\n\tfor {\n\t\tturns++\n\t\ttime.Sleep(200 * time.Millisecond)\n\t}\n}\n',
};
let home, shop, store;
const { open, clickOn, clickNextTo, standsAt, variables, hasVariable, isOver } = hands(() => shop, FOLDER);
const inside = script => home.exec('shop-dev', `cd ${FOLDER} && ${script}`);
const press = key => shop.page.keyboard.press(key);
const isOpen = (name, ms) => until(name, async () => (await shop.text('.tab.active .label-name')) === name, ms);
const noBreakpoints = () => shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');

before(async () => {
	if (options.skip) return;
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, files);
	await open('main.go');
	await store.install(shop, pack);
	// The installation goes on after the click.
	await until('its page, which it shows by itself', async () => (await shop.text('.tab.active .label-name')).includes('Go for VS Code'), 120_000);
});
after(async () => {
	await home?.close();
	store?.close();
});

/** With SHOTS=folder, a test that fails leaves a picture. */
const test = (name, options, work) => nodeTest(name, options, async () => {
	try {
		await work();
	} catch (error) {
		if (process.env.SHOTS) await shop.screenshot(path.join(process.env.SHOTS, `${name.replaceAll(/\W+/g, '-')}.png`));
		const seen = await Promise.all(['.notifications-toasts', '.monaco-dialog-box', '.quick-input-widget', '.repl .monaco-list-row'].map(async part => `${part}: ${(await shop.text(part)).slice(-600)}`));
		// The containers live in the first page: if that has a problem, they end.
		const logs = [home, shop].map(one => one.log.filter(line => !/Copilot|DisposableStore|CloudSandbox/.test(line)).slice(-12).join('\n').slice(-2500));
		// The next test begins without this program.
		await shop.start('workbench.action.debug.stop');
		throw new Error([error.message, ...seen, ...logs].join('\n'), { cause: error });
	}
});

test('it knows the code: definition, usages, a mistake, and the format when somebody saves', options, async () => {
	await open('main.go');
	await clickOn('Add(');
	await press('F12');
	await isOpen('add.go', 60_000);
	await open('main.go');
	await clickOn('Add(');
	await shop.press('Shift', 'F12');
	await until('both files with usages', async () => {
		const rows = await shop.text('.reference-zone-widget .monaco-list-row');
		return rows.includes('main.go') && rows.includes('price.go');
	}, 60_000);
	await press('Escape');

	await open('price.go');
	await clickOn('return');
	await press('End');
	await shop.page.keyboard.type(' ');
	await shop.save();
	await until('the format of Go', async () => /^\treturn Add\(price, price\)$/m.test(await inside('cat price.go')), 60_000);
	await shop.press('Home');
	await shop.page.keyboard.type('nobodyKnows()');
	await press('Enter');
	await until('a line below the mistake', () => shop.page.$('.squiggly-error'), 60_000);
	await shop.command('workbench.action.files.revert');
	await until('no line any more', async () => !await shop.page.$('.squiggly-error'), 60_000);
});

test('somebody sees what a start builds, and can cancel it', options, async () => {
	// What dlv has started. The extension builds a tool of its own at the same time.
	const builds = async () => (await home.exec('shop-dev', "for one in /proc/[0-9]*; do tr '\\0' ' ' < $one/cmdline; echo; done 2>/dev/null")).split('\n').filter(line => /__debug_bin| -N -l /.test(line));
	const said = () => shop.text('.notifications-toasts');
	await open('main.go');
	await press('F5');
	await until('the notice', async () => /Starting to debug/.test(await said()), 60_000);
	await until('the build', async () => (await builds()).length, 60_000);
	await shop.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(one => one.textContent === 'Cancel').click());
	await until('its end', async () => !/Starting to debug/.test(await said()), 30_000);
	await isOver();
	// The build that dlv has begun goes on to its end, as on a PC: the extension only ends dlv.
	await until('the end of dlv', async () => !/dlv dap/.test(await home.exec('shop-dev', 'ps -o args')), 15_000);
});

/** The first time, Go builds its own library for the debugger. A container that has gone would let the test wait for nothing. */
async function firstStop(line) {
	let has = false;
	const stands = until('the first stop', () => standsAt(line).then(() => true, () => false), 300_000).finally(() => has = true);
	stands.catch(() => {});
	const lives = (async () => {
		while (!has) {
			const programs = await home.exec('shop-dev', 'ps -o time,args | sort -r | head -n 3');
			console.log(programs.split('\n').map(row => row.slice(0, 100)).join('\n'));
			await sleep(30_000);
		}
	})();
	await Promise.race([stands, lives.then(() => stands)]);
}

test('a click next to a line and F5 are enough to stop there, and to step into another file', options, async () => {
	await open('main.go');
	await clickNextTo(8);
	await press('F5');
	await firstStop(8);
	await hasVariable('price', '4');
	await press('F11');
	await isOpen('add.go');
	await standsAt(4);
	await noBreakpoints();
	await press('F5');
	await isOver();
	assert.match(await shop.text('.repl .monaco-list-row'), /Together 20/);
});

test('a click stops a program that runs, and it goes on without the debugger', options, async () => {
	const pid = (await home.exec('shop-dev', `cd ${FOLDER} && go build -gcflags='all=-N -l' -o waits ./wait && (./waits >/dev/null 2>&1 & echo $!)`)).trim();
	await open('wait/main.go');
	await clickNextTo(9);
	await standsAt(9);
	await until('its variable', async () => /turns/.test(await variables()), 15_000);
	await noBreakpoints();
	await shop.start('workbench.action.debug.disconnect');
	await isOver();
	const status = await home.exec('shop-dev', `cat /proc/${pid}/status`);
	assert.match(status, /^State:\s+[RS]/m);
	assert.match(status, /^TracerPid:\s+0$/m);
});
