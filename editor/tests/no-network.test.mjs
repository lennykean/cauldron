// The network of an extension is the one of its project's container, and the browser gives it none. Where the container has
// none, the extension hears that at once, with the errors of Node, as on a computer without a network.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const PATIENCE = 10_000;
const pack = make('asks', { activationEvents: ['*'] }, `
	const ways = {
		fetch: () => fetch('https://example.com/'),
		https: () => new Promise((done, fail) => require('https').get('https://example.com/', done).on('error', fail)),
		name: () => require('dns').promises.lookup('example.com'),
		address: () => new Promise((done, fail) => require('net').connect(443, '192.0.2.1', done).on('error', fail)),
		itself: () => new Promise((done, fail) => require('net').connect(9, '127.0.0.1', done).on('error', fail)),
		program: () => require('util').promisify(require('child_process').execFile)('getent', ['hosts', 'example.com']),
	};
	const wait = () => new Promise(done => setTimeout(done, ${PATIENCE}, 'waits'));
	exports.activate = ({ subscriptions }) => subscriptions.push(require('vscode').commands.registerCommand('asks.all', async () => Object.fromEntries(await Promise.all(
		Object.entries(ways).map(async ([name, way]) => [name, await Promise.race([wait(), way().then(() => 'answered', error => String(error.cause?.code ?? error.code))])])))));
`);
let home, shop, store;

before(async () => {
	store = await desktopExtensions([pack]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	// `dev` in a .cauldron is always in a network, so somebody has started this one by hand.
	await home.run('shop-dev', {
		image: 'debian:stable-slim',
		options: '--network none --label cauldron.environment=shop --label cauldron.environment.folder=/workspaces/shop -v shop:/workspaces',
		command: 'sleep 100000',
		ms: 240_000,
	});
	await until('the container to run', () => home.exec('shop-dev', 'mkdir -p /workspaces/shop && echo yes'), 240_000);
	await store.addPrograms(home, 'shop-dev');
	shop = await home.openWindow('?project=shop');
});
after(async () => {
	await home?.close();
	store?.close();
});

test('in a container without a network, each way says so instead of waiting', async t => {
	await store.install(shop, pack);
	const got = await until('the extension', () => shop.command('asks.all').catch(() => undefined), 90_000);
	t.diagnostic(JSON.stringify(got));
	for (const way of ['fetch', 'https', 'name']) assert.match(got[way], /^(EAI_AGAIN|ENOTFOUND)$/, way);
	assert.match(got.address, /^(ENETUNREACH|EHOSTUNREACH)$/);
	assert.equal(got.itself, 'ECONNREFUSED');
	assert.equal(got.program, '2');
});

test('in a window without a project it does not run, and whoever asks for its command hears that at once', async () => {
	await home.reload();
	const start = Date.now();
	await assert.rejects(home.command('asks.all'), /not found/);
	assert.ok(Date.now() - start < PATIENCE);
});
