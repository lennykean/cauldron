// Whether the browser of the tests blocks what it blocks for people. Without its lists, Brave blocks nothing, and says
// nothing about it: see tools/profile.ts. Other browsers have no such lists.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { openPage, until } from './harness.mjs';

const isBrave = /brave/i.test(process.env.CAULDRON_CHROME ?? '');

test('Brave blocks advertisements, and nothing else', { skip: !isBrave && 'only for Brave', timeout: 60_000 }, async () => {
	const visits = [];
	const server = http.createServer(({ headers, url }, response) => {
		visits.push(headers.host + url);
		response.setHeader('content-type', url === '/' ? 'text/html' : 'text/javascript');
		response.end(url === '/' ? '<script src="http://securepubads.g.doubleclick.net/tag/js/gpt.js"></script><script src="http://other.test/own.js"></script>' : '');
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	// The addresses lead here, so only the browser can refuse them.
	const rules = ['*.doubleclick.net', '*.test'].map(name => `MAP ${name} 127.0.0.1:${server.address().port}`);
	const { browser, close } = await openPage({ args: [`--host-resolver-rules=${rules}`] });
	try {
		const page = await browser.newPage();
		const refused = [];
		page.on('requestfailed', request => refused.push(`${new URL(request.url()).host} ${request.failure().errorText}`));
		await page.goto('http://shop.test/');
		await until('both answers', () => visits.includes('other.test/own.js') && refused.length);
		assert.deepEqual(refused, ['securepubads.g.doubleclick.net net::ERR_BLOCKED_BY_CLIENT']);
		assert.ok(!visits.some(visit => visit.startsWith('securepubads')));
	} finally {
		await close();
		server.close();
	}
});
