// Several windows, one local package. No registry receives a request and no real agent runs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { archiveOf } from '../../desktop/src/model/folder/archive.ts';
import { engineOf, finished, run } from '../../tests/story/containers.ts';
import { screen, screenWith } from '../../tests/story/agents-panel.ts';
import { openPage, until } from './harness.mjs';

const volume = 'cauldron-agent-downloads';
const terminal = '.cauldron-agents .terminal-wrapper.active';
const status = '.cauldron-agents [role=status]';
const program = `#!/opt/cauldron/bin/sh
printf '\\033]7501;state=idle:app=claude-code\\033\\\\'
echo 'The local stand-in is ready'
while read -r line; do echo "You asked: $line"; done
`;

/** Enough space to see what comes back, even while other programs write small files. */
async function localArchive(size = 12 << 20) {
	const file = new File([program], 'claude');
	const extra = new File([new Uint8Array(size).fill(1)], 'example.dat');
	const tar = archiveOf([{ path: 'package/claude', file, isProgram: true }, { path: 'package/example.dat', file: extra }]);
	return gzipSync(new Uint8Array(await new Response(tar).arrayBuffer()), { level: 0 });
}

const profile = name => process.env.TEST_PROFILE && path.join(process.env.TEST_PROFILE, name);
const picture = (editor, name) => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, name + '.png'));

function registryFor(archive, send) {
	const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
	const registry = 'https://registry.npmjs.org/';
	const tarball = registry + 'local.tgz';
	const about = JSON.stringify({ version: '1.0.1', dist: { tarball, integrity } });
	return async page => {
		await page.setRequestInterception(true);
		page.on('request', async request => {
			const url = request.url();
			if (!url.startsWith(registry)) return request.continue();
			if (url === tarball && await send() === false) return;
			const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };
			return request.respond({ status: 200, headers, body: url === tarball ? archive : about });
		});
	};
}

test('two projects share one agent download and removing it keeps both installed programs', { timeout: 220_000 }, async t => {
	const archive = await localArchive();
	const release = Promise.withResolvers();
	let downloads = 0;
	const prepare = registryFor(archive, () => {
		downloads++;
		return release.promise;
	});
	const home = await openPage({ address: '', prepare, profile: profile('space') });
	let editor = home;
	const shot = name => picture(editor, name);
	try {
		t.diagnostic(await home.browser.version());
		const engine = await engineOf(home.page);
		const { cauldron } = engine;
		const begin = async name => {
			await finished(cauldron.environments.create({ from: { image: 'library/alpine:3.20.5' }, name }));
			editor = await home.openWindow('?project=' + name);
			await editor.start('cauldron.agents.new', 'claude');
			return editor;
		};
		const ask = async (tab, prompt) => {
			editor = tab;
			await editor.page.bringToFront();
			await screenWith(editor, /The local stand-in is ready/, 45);
			await editor.page.click(terminal);
			await editor.page.keyboard.type(prompt);
			await editor.press('Enter');
			await screenWith(editor, new RegExp('You asked: ' + prompt), 15);
			await shot(prompt);
		};
		const shop = await begin('shop');
		await until('one download', () => downloads === 1, 45_000);
		assert.match(await shop.text(status), /Downloading Claude Code/);
		await shot('downloading');
		const blog = await begin('blog');
		await until('why the second project waits', async () => (await blog.text(status)).includes('Installation queued'), 45_000);
		await shot('waiting');
		release.resolve();
		await ask(shop, 'shop');
		await ask(blog, 'blog');
		t.diagnostic(`Two projects received ${downloads} package download`);
		assert.equal(downloads, 1);

		const kept = async () => (await cauldron.kept()).things.find(one => one.kind === 'volume' && one.id === volume);
		const saved = await until('the saved archive on the disk', async () => {
			const one = await kept();
			return one?.size >= archive.length ? one : false;
		});
		assert.equal(saved.isCache, true);
		assert.equal(saved.returns, 'byItself');
		const files = await cauldron.files.list({ volume }, '/');
		assert.equal(files.length, 1);
		assert.equal(files[0].size, archive.length);
		await blog.command('cauldron.show', { view: 'space', params: { find: volume } });
		const space = await blog.webview('space');
		const check = `[role=row] [aria-label="${volume}"]`;
		await until('the cache row under what comes back', async () => space.evaluate(name => {
			const text = document.body.innerText;
			const row = [...document.querySelectorAll('[role=row]')].find(one => one.textContent?.includes(name));
			return !!row && text.includes('Reclaimable') && !text.includes('can’t be restored')
				&& !!row.querySelector('[data-tip*="Created again when needed"]');
		}, volume));
		const box = await space.waitForSelector(check);
		if (!(await box.evaluate(one => one.checked))) await box.click();
		await shot('space');
		const bytes = (await kept()).size;
		const before = (await cauldron.machine()).space;
		t.diagnostic(`Archive ${archive.length} bytes. Volume ${bytes} bytes. Machine used ${before.used}, free ${before.free}`);
		await (await space.waitForSelector('::-p-xpath(//button[starts-with(., "Remove ")])')).click();
		await until('archive removed', async () => !(await kept()) && !(await space.evaluate(name => [...document.querySelectorAll('[role=row]')].some(one => one.textContent?.includes(name)), volume)));
		const after = await until('the machine to give back the volume', async () => {
			const now = (await cauldron.machine()).space;
			return Math.abs(before.used - now.used - bytes) < (2 << 20) && Math.abs(now.free - before.free - bytes) < (2 << 20) && now;
		});
		t.diagnostic(`After removal the machine used ${after.used} bytes, free ${after.free}. Freely available again ${after.free - before.free}`);
		await shot('removed');
		await ask(shop, 'shop after cleanup');
		await ask(blog, 'blog after cleanup');
		// The starter in a regular shell searches the same program folder as the panel.
		const answer = await run(engine, 'shop-dev', "printf 'from a shell\\n' | /opt/cauldron/starters/claude");
		assert.match(answer, /You asked: from a shell/);
		t.diagnostic('The ordinary shell starter also found the installed stand-in after cleanup');
		assert.equal(downloads, 1);
		await ask(await begin('notes'), 'notes');
		assert.equal(downloads, 2);
		await until('one new download on the disk', async () => (await kept())?.size >= archive.length);
	} catch (error) {
		await shot('failed');
		console.error(editor.log.slice(-8));
		throw error;
	} finally {
		release.resolve();
		await home.close();
	}
});

test('a bad PATH entry does not hide the installed agent or block a first install', { timeout: 140_000 }, async t => {
	let downloads = 0;
	const prepare = registryFor(await localArchive(0), () => { downloads++; });
	const home = await openPage({ address: '', prepare, profile: profile('path') });
	let editor = home;
	try {
		t.diagnostic(await home.browser.version());
		const engine = await engineOf(home.page);
		const breakPath = async (name) => {
			const container = `${name}-dev`;
			await finished(engine.cauldron.environments.create({ from: { image: 'library/alpine:3.20.5' }, name }));
			const folders = await run(engine, container, 'echo "$PATH"');
			t.diagnostic(folders);
			assert.match(folders, /\/usr\/local\/sbin:.*\/usr\/local\/bin:.*\/usr\/bin/);
			await run(engine, container, 'set -e; mkdir -p /usr/local/bin; if [ -d /usr/local/sbin ]; then rmdir /usr/local/sbin; fi; touch /usr/local/sbin; ln -s claude /usr/local/bin/claude');
			return container;
		};
		const odd = await breakPath('odd');
		await engine.cauldron.files.write({ container: odd }, '/usr/bin/claude', new TextEncoder().encode(program), { mode: 0o755 });
		editor = await home.openWindow('?project=odd');
		await editor.command('cauldron.agents.new', 'claude');
		await until('the program or the reason it could not start', async () =>
			(await screen(editor)).includes('The local stand-in is ready') || (await editor.text('.notification-toast')).includes('does not start'));
		const message = await editor.text('.notification-toast');
		t.diagnostic(JSON.stringify({ message, downloads, screen: await screen(editor) }));
		assert.doesNotMatch(message, /does not start/);
		assert.match(await screen(editor), /The local stand-in is ready/);
		assert.equal(downloads, 0);
		await picture(editor, 'odd-path');

		// Without any preinstalled binary, the same broken PATH entries still allow a first install.
		await breakPath('fresh');
		editor = await home.openWindow('?project=fresh');
		await editor.command('cauldron.agents.new', 'claude');
		await screenWith(editor, /The local stand-in is ready/, 45);
		assert.equal(downloads, 1);
	} finally {
		await picture(editor, 'odd-path-install');
		await home.close();
	}
});

test('a silent registry releases the next project after one idle minute', { timeout: 160_000 }, async t => {
	let downloads = 0;
	const prepare = registryFor(await localArchive(0), () => ++downloads > 1);
	const home = await openPage({ address: '', prepare, profile: profile('stalled') });
	let first, second;
	try {
		t.diagnostic(await home.browser.version());
		const { cauldron } = await engineOf(home.page);
		for (const name of ['first', 'second']) await finished(cauldron.environments.create({ from: { image: 'library/alpine:3.20.5' }, name }));
		first = await home.openWindow('?project=first');
		second = await home.openWindow('?project=second');
		await first.start('cauldron.agents.new', 'claude');
		await until('the withheld package', () => downloads === 1, 45_000);
		const began = performance.now();
		await second.start('cauldron.agents.new', 'claude');
		await until('the second project to wait', async () => (await second.text(status)).includes('Installation queued'));
		await picture(second, 'stalled-wait');
		await first.page.bringToFront();
		await until('the reason the download stopped', async () => (await first.text('.notification-toast')).includes('sent no data for 60 seconds'), 75_000);
		assert.match(await first.text('.notification-toast'), /check the network and try again/);
		t.diagnostic(`The first project stopped waiting after ${Math.round(performance.now() - began)} ms`);
		await picture(first, 'stalled-error');
		await second.page.bringToFront();
		await screenWith(second, /The local stand-in is ready/, 45);
		assert.equal(downloads, 2);
		await picture(second, 'stalled-recovery');
	} catch (error) {
		if (first && second) {
			t.diagnostic(JSON.stringify({ downloads, first: await first.text(status), second: await second.text(status) }));
			await picture(second, 'stalled-failed');
		}
		throw error;
	} finally {
		await home.close();
	}
});
