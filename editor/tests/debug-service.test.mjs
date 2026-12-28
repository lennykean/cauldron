// A click next to a line number stops a program in another container of the project, which has the files in another
// folder. With the real machine. Build the page first: npm run build:page
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const PATIENCE = 240_000;
const files = {
	'.cauldron': `
dev:
  image: alpine:3.20.5
services:
  api:
    image: node:24-alpine
    working_dir: /app
    volumes: ['./api:/app']
    command: node --watch server.js
    stop_signal: KILL
`,
	'api/package.json': '{ "name": "api" }\n',
	'api/server.js': `const { createServer } = require('node:http');
const { priceOf } = require('./price.js');

createServer((request, response) => response.end(priceOf(request.url.slice(1)))).listen(3000);
`,
	'api/price.js': `exports.priceOf = product => {
  const price = product.length * 5;
  return product + ' costs ' + price;
};
`,
};

let home, shop;
const picture = name => process.env.SHOTS && shop?.screenshot(path.join(process.env.SHOTS, `${name}.png`));
const test = (name, work) => nodeTest(name, { timeout: PATIENCE }, async () => {
	try {
		await work();
	} catch (error) {
		await picture(`failed-${name.replaceAll(/\W+/g, '-')}`);
		throw new Error(`${error.message}\n${shop?.log.filter(line => !/DisposableStore/.test(line)).slice(-15).join('\n').slice(0, 3000)}`, { cause: error });
	}
});
const { open, clickNextTo, standsAt, hasVariable, isOver, isConnected } = hands(() => shop, '/workspaces/shop');

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files);
}, { timeout: PATIENCE });
after(() => home?.close());

test('a click stops a service in its own container', async () => {
	const { api, dev } = await home.page.evaluate(async () => {
		const [{ containers }] = await globalThis.testEngine.cauldron.environments.list();
		return { api: containers.find(({ service }) => service === 'api').container, dev: containers[0].container };
	});
	const ask = name => home.exec(api, `wget -qO- http://127.0.0.1:3000/${name}`);
	await until('the service', () => ask('tea').catch(() => undefined), 30_000);
	await open('api/price.js');
	const clicked = performance.now();
	await clickNextTo(3);
	await isConnected('api');
	console.log(`A click to the connected program: ${Math.round(performance.now() - clicked)} ms`);
	const asked = performance.now();
	const answer = ask('coffee');
	await standsAt(3);
	console.log(`A request to the breakpoint: ${Math.round(performance.now() - asked)} ms`);
	await hasVariable('price', 30);
	await picture('service-request');
	await shop.press('F5');
	assert.equal((await answer).trim(), 'coffee costs 30');

	await home.exec(dev, "sed -i 's/ \\* 5/ * 6/' /workspaces/shop/api/price.js");
	await until('the next program', async () => {
		// It does not wait for the debugger, so the first request can come too early.
		void ask('coffee').catch(() => {});
		await new Promise(resolve => setTimeout(resolve, 700));
		return shop.page.$('.glyph-margin-widgets [class*="stackframe"]');
	}, 30_000);
	await hasVariable('price', 36);
	await shop.command('workbench.debug.viewlet.action.removeAllBreakpoints');
	await shop.command('workbench.action.debug.stop');
	await isOver();
	await until('the service without the debugger', async () => (await ask('tea').catch(() => '')).trim() === 'tea costs 18', 20_000);
});
