// Run and debug, as somebody does it in a project: click next to a line number, press F5, look at the variables. The
// programs run in the container, on the real machine. Build the page first: npm run build:page
//
// With JS_DEBUG=FILE.vsix, the debugger is that one, without a change, in place of the one in the page.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, afterEach, before, test as nodeTest } from 'node:test';
import { hands } from './debugging.mjs';
import { desktopExtensions, logs } from './desktop.mjs';
import { openPage, until } from './harness.mjs';

const PATIENCE = 120_000;
const FOLDER = '/workspaces/shop';
const files = {
	'sum.js': `const list = [1, 2, 3];
let sum = 0;
for (const number of list) {
  sum += number;
}
console.log('The sum is', sum);
`,
	'api/package.json': '{ "type": "module", "scripts": { "start": "node main.ts" } }',
	'api/price.ts': `interface Item {
  name: string;
  price: number;
}

export function total(items: Item[], discount = 0): number {
  const sum = items.reduce((sum, { price }) => sum + price, 0);
  return sum * (1 - discount);
}
`,
	'api/main.ts': `import { total } from './price.ts';

const cart = [{ name: 'Tea', price: 4 }, { name: 'Pot', price: 16 }];
console.log('Together', total(cart, 0.25));
`,
	'web/server.js': `const http = require('node:http');
const { greet } = require('./greet.js');

http.createServer((request, response) => response.end(greet(request.url.slice(1)))).listen(3000);
`,
	'web/greet.js': `exports.greet = name => {
  const text = 'Hello ' + name;
  return text + '!';
};
`,
	'web/package.json': '{}',
	'late/package.json': '{}',
	'late/late.js': `require('node:http').createServer((request, response) => {
  const text = 'Late ' + request.url.slice(1);
  response.end(text);
}).listen(4000);
`,
};

const released = process.env.JS_DEBUG;
let home, shop, desktop;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await picture(name.replaceAll(/\W+/g, '-'));
		if (released) console.log(await logs(shop, 'shop-dev'));
		throw new Error(`${error.message}\n${shop.log.filter(line => !/DisposableStore|Git installation/.test(line)).slice(-15).join('\n').slice(0, 3000)}`, { cause: error });
	}
});

before(async () => {
	if (released) desktop = await desktopExtensions([released], { hidden: ['js-debug'] });
	home = await openPage({ address: '', args: desktop?.args, prepare: desktop?.prepare });
	await home.run('shop-dev', {
		image: 'node:24-alpine',
		options: `--label cauldron.environment=shop --label cauldron.environment.folder=${FOLDER} -v shop:/workspaces`,
		command: 'sleep 100000',
		ms: PATIENCE,
	});
	await until('the container to run', () => home.exec('shop-dev', 'echo yes'), PATIENCE);
	for (const [name, content] of Object.entries(files)) {
		await home.exec('shop-dev', `mkdir -p ${path.posix.dirname(`${FOLDER}/${name}`)}; echo ${Buffer.from(content).toString('base64')} | base64 -d > ${FOLDER}/${name}`);
	}
	if (released) await desktop.addPrograms(home, 'shop-dev');
	shop = await home.openWindow('?project=shop');
	// A new window gives it to the shell.
	await until('the keyboard', () => shop.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')));
	if (!released) return;
	await desktop.install(shop, released);
	// VS Code learns only after the installation for which files the debugger has breakpoints.
	await open('sum.js');
	await until('the breakpoints of the debugger', async () => {
		await shop.command('editor.debug.action.toggleBreakpoint');
		return shop.page.$('.codicon-debug-breakpoint, .codicon-debug-breakpoint-unverified');
	}, 30_000);
	await shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');
});
after(async () => {
	await home?.close();
	desktop?.close();
});
afterEach(async () => {
	await shop?.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await shop?.command('workbench.action.debug.stop');
});

const { open, clickNextTo, standsAt, hasVariable, isOver, isConnected } = hands(() => shop, FOLDER);

test('F5 runs the file that is open, and it stops where somebody has clicked', async () => {
	await open('sum.js');
	await clickNextTo(4);
	const started = performance.now();
	await shop.press('F5');
	await standsAt(4);
	console.log(`F5 to the breakpoint: ${Math.round(performance.now() - started)} ms`);
	await hasVariable('number', 1);
	console.log(`and the variables: ${Math.round(performance.now() - started)} ms`);
	await picture('stopped');
	await shop.press('F5');
	await hasVariable('number', 2);
	await shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await shop.press('F5');
	await until('what it prints', async () => /The sum is 6/.test(await shop.terminal()));
	await isOver();
});

test('F5 also starts something while a server is only connected', async () => {
	await home.exec('shop-dev', `cd ${FOLDER}/web && { node server.js < /dev/null > /tmp/server.log 2>&1 & echo $! > /tmp/server.pid; }`);
	await open('web/greet.js');
	await clickNextTo(3);
	await isConnected('server.js');
	await open('sum.js');
	await clickNextTo(4);
	await shop.press('F5');
	await standsAt(4);
	await hasVariable('number', 1);

	// Fast presses go from stop to stop, and start nothing else.
	await until('what it prints', async () => {
		await shop.press('F5');
		await new Promise(resolve => setTimeout(resolve, 50));
		return /The sum is 6/.test(await shop.terminal());
	});
	await new Promise(resolve => setTimeout(resolve, 2000));
	assert.equal(await shop.page.$('.glyph-margin-widgets [class*="stackframe"]'), null, 'nothing has started again');

	// The server is still connected.
	const answer = home.exec('shop-dev', 'wget -T 20 -qO- http://127.0.0.1:3000/Ada');
	await standsAt(3);
	await shop.press('F5');
	assert.equal((await answer).trim(), 'Hello Ada!');
	await home.exec('shop-dev', 'kill $(cat /tmp/server.pid)');
	await isOver();
});

test('F5 runs what they choose, and stops in TypeScript', async () => {
	await open('api/price.ts');
	await clickNextTo(8);
	await shop.press('F5');
	await until('the question what should run', async () => /npm run start/.test(await shop.text('.quick-input-list .monaco-list-row.focused')) && shop.page.evaluate(() => !!document.activeElement?.closest('.quick-input-widget')));
	await shop.page.keyboard.press('Enter');
	await standsAt(8);
	await hasVariable('sum', 20);
	await picture('typescript');
	await shop.press('F5');
	await until('what it prints', async () => /Together 15/.test(await shop.terminal()));
	await isOver();
	assert.match(await shop.terminal(), /[#$] *$/m, 'there is a shell after the program');
});

test('a click is all, if the program runs already', async () => {
	await home.exec('shop-dev', `cd ${FOLDER} && { node --watch --inspect web/server.js < /dev/null > /tmp/server.log 2>&1 & }`);
	const ask = name => home.exec('shop-dev', `wget -qO- http://127.0.0.1:3000/${name}`);
	await until('the server', () => ask('you').catch(() => undefined), 30_000);
	await open('web/greet.js');
	const clicked = performance.now();
	await clickNextTo(3);
	await isConnected('server.js');
	console.log(`A click to the connected program: ${Math.round(performance.now() - clicked)} ms`);
	await picture('connected');

	const asked = performance.now();
	let answer = ask('Ada');
	await standsAt(3);
	console.log(`A request to the breakpoint: ${Math.round(performance.now() - asked)} ms`);
	await hasVariable('text', "'Hello Ada'");
	await picture('request');
	await shop.press('F5');
	assert.equal((await answer).trim(), 'Hello Ada!');

	// `node --watch` starts another program, and the debugger goes on with that.
	const program = () => shop.page.evaluate(() => /server\.js \[(\d+)\]/.exec(document.querySelector('.debug-call-stack')?.textContent)?.[1]);
	const first = await program();
	await home.exec('shop-dev', `cd ${FOLDER}/web && sed -i s/Hello/Bye/ greet.js`);
	await until('the debugger to be in the next program', async () => { const next = await program(); return next && next !== first; }, 30_000);
	// The program does not wait for the debugger, so the first requests can come too early.
	await home.exec('shop-dev', '{ for i in $(seq 40); do wget -qO- http://127.0.0.1:3000/; sleep 0.5; done > /dev/null 2>&1 & }');
	await standsAt(3);
	await hasVariable('text', "'Bye '");
	await shop.press('F5');
});

test('says at the line what keeps the debugger out', async () => {
	// `server.js` still runs with --inspect, and has the port.
	await open('late/late.js');
	await clickNextTo(3);
	await home.exec('shop-dev', `cd ${FOLDER}/late && { node late.js < /dev/null > /tmp/late.log 2>&1 & echo $! > /tmp/late.pid; }`);
	await until('the reason', () => shop.page.evaluate(() => [...document.querySelectorAll('.view-line span')].some(one => getComputedStyle(one, '::after').content.includes('start late.js with --inspect-port=0: server.js has port 9229'))), 30_000);
	await picture('port-taken');
	assert.equal(await home.exec('shop-dev', 'cat /tmp/late.log; kill $(cat /tmp/late.pid)'), '', 'the program does not notice');
});

test('the breakpoint can be there before the program', async () => {
	await open('late/late.js');
	await clickNextTo(3);
	const started = performance.now();
	await home.exec('shop-dev', `cd ${FOLDER}/late && { node --watch --inspect-port=0 late.js < /dev/null > /tmp/late.log 2>&1 & }`);
	await isConnected('late.js');
	console.log(`From the start of a program to the debugger: ${Math.round(performance.now() - started)} ms`);
	const ask = name => home.exec('shop-dev', `wget -T 3 -qO- http://127.0.0.1:4000/${name}`);
	const answer = ask('Ada');
	await standsAt(3);
	await hasVariable('text', "'Late Ada'");
	await shop.press('F5');
	assert.equal((await answer).trim(), 'Late Ada');

	// Somebody who has disconnected it does not want it back after each change.
	await shop.command('workbench.action.debug.stop');
	await isOver();
	// Just after the debugger has gone, a change still looks like the reason for it.
	await new Promise(resolve => setTimeout(resolve, 2500));
	await home.exec('shop-dev', `cd ${FOLDER}/late && sed -i s/Late/Later/ late.js`);
	await until('the next program', async () => (await ask('Ada').catch(() => '')).trim() === 'Later Ada', 30_000);
	await new Promise(resolve => setTimeout(resolve, 4000));
	assert.equal((await ask('Bob')).trim(), 'Later Bob');
	await isOver();
});
