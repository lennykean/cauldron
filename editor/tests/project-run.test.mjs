// dev.run on the real machine. One failure leaves a shell, the other ends its terminal.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { openProject } from './debugging.mjs';
import { openPage, until } from './harness.mjs';

const files = {
	'.cauldron': `dev:
  image: alpine:3.20.5
  run:
    web: cd child && export FROM_START=kept && sh web.sh
    api: echo api >>/tmp/api
    short: exec sh short.sh
`,
	'child/web.sh': `echo web >>/tmp/web
if [ ! -e /tmp/fixed ]; then
  echo "first of many lines"
  seq 1 300
  echo "web has stopped"
  echo "missing file at the end" >&2
  exit 12
fi
echo ready >/tmp/ready
`,
	'short.sh': `echo short >>/tmp/short
echo "short job stopped" >&2
exit 7
`,
};

async function focusWeb(shop) {
	await shop.command('workbench.action.terminal.focus');
	const text = await until('the terminal of the web command', async () => {
		const text = await shop.terminal();
		if (text.includes('missing file at the end')) return text;
		await shop.command('workbench.action.terminal.focusNext');
	});
	assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
}

/** The web command's shell should still know the folder and variable it set. */
async function checkShell(shop, output) {
	await focusWeb(shop);
	await shop.typeInTerminal('echo "$PWD $FROM_START" >/tmp/where\r');
	const line = await until('the first command in the shell', () => output('cat /tmp/where'));
	assert.equal(line, '/workspaces/shop/child kept');
	return line;
}

async function retryFor(shop, command, line, code) {
	const item = await until('the failed run with the last line of stderr from ' + command, async () => {
		for (const entry of await shop.page.$$('.notifications-toasts .notification-list-item')) {
			const text = await entry.evaluate(e => e.textContent);
			if (text.includes(command) && text.includes(line)) return { entry, text };
		}
	}, 20_000);
	assert.match(item.text, new RegExp(`Exit code ${code}\\.`));
	const buttons = [];
	for (const button of await item.entry.$$('.monaco-button')) {
		if ((await button.evaluate(e => e.textContent)).trim() === 'Run Again') buttons.push(button);
	}
	assert.equal(buttons.length, 1);
	return { retry: buttons[0], text: item.text };
}

test('each failed start shows its last lines and a way to retry only that command', { timeout: 180_000 }, async t => {
	const profile = await mkdtemp(join(tmpdir(), 'run-'));
	let home;
	t.after(async () => {
		try { await home?.close(); }
		finally { await rm(profile, { recursive: true, force: true, maxRetries: 10 }); }
	});
	home = await openPage({ address: '', profile });
	t.diagnostic(`${await home.page.browser().version()} in ${basename(profile)}`);
	const shop = await openProject(home, files, 90_000);
	const shot = name => process.env.SHOTS && shop.screenshot(join(process.env.SHOTS, name + '.png'));
	const output = async script => (await home.exec('shop-dev', script)).trim();
	const attempts = () => output('cat /tmp/web /tmp/api /tmp/short');
	const visible = () => shop.page.$$eval('.notifications-toasts .notification-list-item', items => items.map(item => item.textContent));
	const notices = async phase => {
		const rows = await visible();
		t.diagnostic(phase + ' (' + rows.length + ' notices): ' + JSON.stringify(rows));
		return rows.sort();
	};
	const terminals = () => shop.text('.terminal-tabs-entry, .single-terminal-tab');
	try {
		await until('all three start commands', async () => (await attempts()) === 'web\napi\nshort', 30_000);
		t.diagnostic('First attempts: ' + JSON.stringify(await attempts()));
		t.diagnostic('First shell command: ' + await checkShell(shop, output));
		const web = await retryFor(shop, 'sh web.sh', 'missing file at the end', 12);
		assert.match(web.text, /web has stopped/);
		assert.doesNotMatch(web.text, /first of many lines/);
		t.diagnostic(web.text);
		const short = await retryFor(shop, 'exec sh short.sh', 'short job stopped', 7);
		t.diagnostic(short.text);
		const failed = await notices('At startup');
		await shot('failed');
		await output('touch /tmp/fixed');
		await web.retry.click();
		await until('the retried command to succeed', async () => (await output('cat /tmp/ready')) === 'ready', 30_000);
		assert.equal(await attempts(), 'web\nweb\napi\nshort');
		t.diagnostic('After retry: ' + JSON.stringify(await attempts()));
		t.diagnostic('Terminals after retry: ' + JSON.stringify(await terminals()));
		const retried = await notices('After retry');
		await shot('retried');
		assert.deepEqual(failed, [web.text, short.text].sort(), 'Show each failed command just once');
		assert.deepEqual(retried, [short.text], 'Only the unretried error should remain');
		await output("echo 'echo short >>/tmp/short; echo ready >/tmp/short-ready' >/workspaces/shop/short.sh");
		const remaining = await retryFor(shop, 'exec sh short.sh', 'short job stopped', 7);
		await remaining.retry.click();
		await until('the retried short command', async () => (await output('cat /tmp/short-ready')) === 'ready');
		assert.equal(await attempts(), 'web\nweb\napi\nshort\nshort');
		assert.deepEqual(await notices('After both retries'), []);

		await focusWeb(shop);
		await shop.command('workbench.action.terminal.relaunch');
		await until('a manual relaunch of the web command', async () => (await attempts()) === 'web\nweb\nweb\napi\nshort\nshort');
		await shop.typeInTerminal('echo "$PWD $FROM_START ${CAULDRON_RUN_REQUEST-unset}" >/tmp/relaunched\r');
		const line = await until('the first command after relaunch', () => output('cat /tmp/relaunched'));
		assert.equal(line, '/workspaces/shop/child kept unset');
		t.diagnostic('Relaunched shell: ' + line);
		assert.deepEqual(await notices('After relaunch'), []);
		await shot('relaunched');
		await shop.typeInTerminal('exit 7\r');
		const alert = async pattern => (await visible()).find(text => pattern.test(text));
		const shellExit = await until('the relaunched shell’s own exit', () => alert(/exit code: 7/i));
		t.diagnostic(shellExit);
		assert.match(shellExit, /sh web\.sh/);
		assert.doesNotMatch(shellExit, /Run Again|failed to launch|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
		await shot('shell-exit');

		await shop.command('workbench.action.terminal.new');
		await shop.typeInTerminal('echo manual >/tmp/manual\r');
		assert.equal(await until('the manual shell', () => output('cat /tmp/manual')), 'manual');
		const ordinary = command => shop.command('cauldron.openTerminal', 'shop-dev', { command });
		await ordinary(['/bin/sh', '-c', 'echo other >/tmp/other; exit 7']);
		assert.equal(await until('the unrelated command', () => output('cat /tmp/other')), 'other');
		const other = await until('a normal terminal exit alert', () => alert(/other.*exit code: 7/i));
		assert.doesNotMatch(other, /Run Again|short job stopped/);
		t.diagnostic(other);
		await shot('ordinary');
		await ordinary(['/missing-shop-program']);
		const missing = await until('a genuine terminal launch error', () => alert(/failed to launch.*missing-shop-program|missing-shop-program.*failed to launch/i));
		t.diagnostic(missing);
		await shot('missing');
	} catch (error) {
		t.diagnostic('Notifications: ' + await shop.text('.notifications-toasts'));
		t.diagnostic('Terminals: ' + JSON.stringify(await terminals()));
		t.diagnostic('Active terminal: ' + await shop.terminal());
		t.diagnostic(shop.log.slice(-20).join('\n'));
		await shot('last');
		throw error;
	}
});
