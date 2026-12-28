// Ports column shows live dev-server ports; project editor offers a quiet "Port N open" / "Open Preview" notice
// without stealing focus, skips non-HTTP / debugger / ephemeral ports, and obeys remote.autoForwardPorts / portsAttributes.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { openPage, sleep, until } from './harness.mjs';

const files = {
	'.cauldron': 'dev:\n  image: node:24-alpine\n',
	'app.js': 'export const ok = true;\n',
};

let home;
let shop;
const { open, clickOn } = hands(() => shop, '/workspaces/shop');
const shot = (target, name) => process.env.SHOTS && target.screenshot(path.join(process.env.SHOTS, `${name}.png`));

async function startHttp(port, body, container = 'shop-dev', pidFile, headCountFile) {
	const countHead = headCountFile
		? `const fs=require('fs');let h=0;fs.writeFileSync(${JSON.stringify(headCountFile)},'0');`
		: '';
	const onReq = headCountFile
		? `if(q.method==='HEAD'){h++;fs.writeFileSync(${JSON.stringify(headCountFile)},String(h));}`
		: '';
	const code = `${countHead}require('http').createServer((q,r)=>{${onReq}r.setHeader('content-type','text/html');r.end(${JSON.stringify(body)});}).listen(${port},'0.0.0.0')`;
	const savePid = pidFile ? `echo $! > ${pidFile}; ` : '';
	await home.exec(container, `node -e ${JSON.stringify(code)} >/dev/null 2>&1 </dev/null & ${savePid}true`);
}

async function startRawTcp(port) {
	const code = `require('net').createServer(s=>{s.write(Buffer.from([0,0,0,8,0x45]));s.end();}).listen(${port},'0.0.0.0')`;
	await home.exec('shop-dev', `node -e ${JSON.stringify(code)} >/dev/null 2>&1 </dev/null &`);
}

async function writeSettings(settings) {
	await home.exec('shop-dev', `mkdir -p /workspaces/shop/.vscode && cat <<'EOF' > /workspaces/shop/.vscode/settings.json\n${JSON.stringify(settings, null, 2)}\nEOF`);
}

async function previewHasText(expected) {
	for (const frame of shop.page.frames()) {
		const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
		if (text.includes(expected)) return true;
	}
	return false;
}

before(async () => {
	home = await openPage({ address: '' });
	shop = await openProject(home, files);
});

after(async () => {
	await home?.close().catch(() => {});
});

test('shows dev-server port in Ports column and quiet notice without stealing focus; skips DB, debugger, and ephemeral ports', { timeout: 120_000 }, async () => {
	await open('app.js');
	await clickOn('export');
	const focusedBefore = await shop.page.evaluate(() => Boolean(document.activeElement?.closest('.editor-instance')));
	assert.equal(focusedBefore, true, 'editor must have focus before server starts');

	await startRawTcp(5432);
	await startHttp(9229, '<h1>debugger</h1>');
	await startHttp(45678, '<h1>ephemeral</h1>');
	await startHttp(5173, '<h1>hello-5173</h1>', 'shop-dev', '/tmp/p5173.pid', '/tmp/p5173.heads');

	// Quiet notice appears in the project editor for 5173 only.
	await until('Port 5173 open notice', async () => (await shop.text('.notification-list-item')).includes('Port 5173 open'), 30_000);
	await sleep(1500);
	const notices = await shop.text('.notification-list-item');
	assert.match(notices, /Port 5173 open/);
	assert.match(notices, /Open Preview/);
	assert.doesNotMatch(notices, /5432|9229|45678/);

	// Keyboard focus must stay in the editor.
	const focusedAfter = await shop.page.evaluate(() => Boolean(document.activeElement?.closest('.editor-instance')));
	assert.equal(focusedAfter, true, 'port notice must not steal keyboard focus from the editor');
	await shot(shop, 'open-ports-notice');

	// Containers desktop view shows 5173 as a link in the Ports column, hides debugger/ephemeral ports, and does not link 5432.
	const containersView = await home.webview('containers', 20_000);
	await until('5173 in Ports column', async () => {
		const links = await containersView.$$eval('a', (all) => all.map((a) => a.textContent?.trim()));
		return links.includes('5173');
	}, 20_000);
	const listText = await containersView.evaluate(() => document.body.innerText);
	const listLinks = await containersView.$$eval('a', (all) => all.map((a) => a.textContent?.trim()));
	assert.doesNotMatch(listText, /\b(9229|45678)\b/);
	assert.ok(!listLinks.includes('5432'), `database port 5432 must not be a browser link: ${JSON.stringify(listLinks)}`);
	await shot(home, 'open-ports-list');

	// Clicking "Open Preview" opens the preview beside showing hello-5173.
	const openPreviewBtn = await until('Open Preview button', async () => {
		for (const btn of await shop.page.$$('.notification-list-item .monaco-button')) {
			if ((await btn.evaluate((el) => el.textContent?.trim())) === 'Open Preview') return btn;
		}
	});
	await openPreviewBtn.click();
	await until('preview shows hello-5173', () => previewHasText('hello-5173'), 30_000);
});

test('does not repeat notice across reload for the same running server, and notifies again after restart', { timeout: 120_000 }, async () => {
	const headsBeforeReload = Number((await home.exec('shop-dev', 'cat /tmp/p5173.heads')).trim());
	assert.ok(headsBeforeReload >= 1, `initial startup should have probed 5173 with HEAD / (got ${headsBeforeReload})`);

	await shop.page.reload({ waitUntil: 'domcontentloaded' });
	await shop.ready();
	await until('reloaded editor ready', () => shop.page.evaluate(() => Boolean(globalThis.editor)), 30_000);
	for (let i = 0; i < 14; i++) {
		const seen = await shop.text('.notification-list-item');
		assert.doesNotMatch(seen, /Port 5173 open/, 'reloading while 5173 still listens must not show the notice again');
		await sleep(300);
	}
	const headsAfterReload = Number((await home.exec('shop-dev', 'cat /tmp/p5173.heads')).trim());
	assert.equal(headsAfterReload, headsBeforeReload, 'reloading while 5173 still listens must not probe 5173 again');

	// Stopping the server for longer than the 30 s grace period and restarting must trigger the notice once more.
	await home.exec('shop-dev', 'kill $(cat /tmp/p5173.pid) 2>/dev/null || true');
	await until('5173 stopped listening', async () => {
		const ports = await home.page.evaluate(async () => (await globalThis.testEngine.cauldron.network.inspect()).ports);
		return !ports.some((p) => p.port === 5173);
	}, 20_000);
	// Wait until PortWatch records closedAt in localStorage, then age it past the 30 s grace window
	// (the node --watch test below verifies real-time suppression inside the 30 s window).
	await until('5173 closedAt recorded', () => shop.page.evaluate(() => {
		for (const key of Object.keys(localStorage)) {
			if (!key.startsWith('cauldron.portNotices:')) continue;
			const map = JSON.parse(localStorage.getItem(key) ?? '{}');
			if (Object.entries(map).some(([k, v]) => k.endsWith('/5173') && typeof v === 'number')) return true;
		}
		return false;
	}), 15_000);
	await shop.page.evaluate(() => {
		for (const key of Object.keys(localStorage)) {
			if (!key.startsWith('cauldron.portNotices:')) continue;
			const map = JSON.parse(localStorage.getItem(key) ?? '{}');
			for (const portKey of Object.keys(map)) {
				if (typeof map[portKey] === 'number') map[portKey] -= 31_000;
			}
			localStorage.setItem(key, JSON.stringify(map));
		}
	});
	await startHttp(5173, '<h1>hello-5173-again</h1>', 'shop-dev', '/tmp/p5173.pid', '/tmp/p5173.heads');
	await until('Port 5173 open notice after restart', async () => (await shop.text('.notification-list-item')).includes('Port 5173 open'), 30_000);
});

test('slow first response (6 s) still notifies with a single HEAD /, and node --watch restart does not repeat the notice', { timeout: 120_000 }, async () => {
	// 1. Server that takes 6 s before answering its first request (like Next.js / Rails first compile).
	const slowCode = `const fs=require('fs');let h=0;fs.writeFileSync('/tmp/p5299.heads','0');require('http').createServer((q,r)=>{if(q.method==='HEAD'){h++;fs.writeFileSync('/tmp/p5299.heads',String(h));}setTimeout(()=>{r.setHeader('content-type','text/html');r.end('<h1>slow-5299</h1>');},6000);}).listen(5299,'0.0.0.0');`;
	await home.exec('shop-dev', `node -e ${JSON.stringify(slowCode)} >/dev/null 2>&1 </dev/null &`);
	await until('Port 5299 open notice after 6 s first response', async () => (await shop.text('.notification-list-item')).includes('Port 5299 open'), 30_000);
	const slowHeads = Number((await home.exec('shop-dev', 'cat /tmp/p5299.heads')).trim());
	assert.equal(slowHeads, 1, `slow first-response server must receive exactly one HEAD / (got ${slowHeads})`);

	// 2. node --watch server: saving the file restarts the server on the same port and must NOT repeat the notice or HEAD /.
	await home.exec('shop-dev', `cat <<'EOF' > /tmp/watch-server.js
const fs = require('fs');
fs.appendFileSync('/tmp/p5300.starts', 'start\\n');
require('http').createServer((q, r) => {
  if (q.method === 'HEAD') fs.appendFileSync('/tmp/p5300.heads', 'head\\n');
  r.setHeader('content-type', 'text/html');
  r.end('<h1>v1</h1>');
}).listen(5300, '0.0.0.0');
EOF
rm -f /tmp/p5300.starts /tmp/p5300.heads
node --watch /tmp/watch-server.js >/dev/null 2>&1 </dev/null &`);
	await until('Port 5300 open notice from node --watch', async () => (await shop.text('.notification-list-item')).includes('Port 5300 open'), 30_000);
	// Dismiss existing notifications so any repeat notice is unmistakably visible.
	await shop.command('notifications.clearAll').catch(() => {});
	await sleep(500);
	const headsBeforeSave = (await home.exec('shop-dev', 'wc -l < /tmp/p5300.heads')).trim();
	assert.equal(headsBeforeSave, '1', `node --watch server should be probed once initially (got ${headsBeforeSave})`);

	// Trigger a save that causes node --watch to restart the process.
	await home.exec('shop-dev', `sed -i 's/v1/v2/' /tmp/watch-server.js`);
	await until('node --watch restarted server', async () => {
		const starts = Number((await home.exec('shop-dev', 'wc -l < /tmp/p5300.starts')).trim());
		return starts >= 2;
	}, 20_000);
	for (let i = 0; i < 12; i++) {
		const seen = await shop.text('.notification-list-item');
		assert.doesNotMatch(seen, /Port 5300 open/, 'node --watch restart after save must not show Port 5300 open again');
		await sleep(300);
	}
	const headsAfterSave = (await home.exec('shop-dev', 'wc -l < /tmp/p5300.heads')).trim();
	assert.equal(headsAfterSave, '1', `node --watch restart must not send another HEAD / (got ${headsAfterSave})`);
});

test('obeys remote.autoForwardPorts and remote.portsAttributes', { timeout: 120_000 }, async () => {
	await writeSettings({ 'remote.autoForwardPorts': false });
	await sleep(1000);
	await startHttp(5174, '<h1>hello-5174</h1>');
	await sleep(3500);
	const notices = await shop.text('.notification-list-item');
	assert.doesNotMatch(notices, /Port 5174 open/, 'remote.autoForwardPorts: false must suppress notices');

	await writeSettings({
		'remote.autoForwardPorts': true,
		'remote.portsAttributes': {
			'5175': { onAutoForward: 'openPreview' },
		},
	});
	await sleep(1000);
	await startHttp(5175, '<h1>hello-5175</h1>');
	await until('preview auto-opens for 5175', () => previewHasText('hello-5175'), 30_000);
});

test('obeys devcontainer.json portsAttributes (silent suppresses notice, ignore prevents HTTP probe)', { timeout: 180_000 }, async () => {
	// Close the first project window and stop shop-dev so its background node servers don't consume memory or program slots.
	await shop.page.close().catch(() => {});
	await home.page.evaluate(() => globalThis.testEngine.docker.containers.stop('shop-dev', { t: 0 })).catch(() => {});
	const devcFiles = {
		'.devcontainer/devcontainer.json': JSON.stringify({
			image: 'node:24-alpine',
			portsAttributes: {
				'3000': { onAutoForward: 'silent' },
				'3500-9999': { onAutoForward: 'ignore' },
				'5180': { onAutoForward: 'notify' },
			},
		}, null, 2),
		'index.js': 'export const devc = true;\n',
	};
	const devc = await openProject(home, devcFiles, 180_000, 'devc');
	try {
		// Start a silent HTTP server on 3000, an ignored raw TCP counter on 4000, and a normal HTTP server on 5180.
		await startHttp(3000, '<h1>silent-3000</h1>', 'devc-dev');
		const countCode = "const fs=require('fs'),net=require('net');let n=0;fs.writeFileSync('/tmp/p4000','0');net.createServer(s=>{n++;fs.writeFileSync('/tmp/p4000',String(n));s.end();}).listen(4000,'0.0.0.0');";
		await home.exec('devc-dev', `node -e ${JSON.stringify(countCode)} >/dev/null 2>&1 </dev/null &`);
		await startHttp(5180, '<h1>normal-5180</h1>', 'devc-dev');

		// Wait until PortWatch has definitely processed ports (5180 notice appears).
		await until('Port 5180 open notice in devc', async () => (await devc.text('.notification-list-item')).includes('Port 5180 open'), 30_000);
		await sleep(2000);

		const notices = await devc.text('.notification-list-item');
		assert.match(notices, /Port 5180 open/);
		assert.doesNotMatch(notices, /Port 3000 open/, 'devcontainer.json silent port must not show a notice');
		assert.doesNotMatch(notices, /Port 4000 open/, 'devcontainer.json ignored port must not show a notice');

		const count = (await home.exec('devc-dev', 'cat /tmp/p4000')).trim();
		assert.equal(count, '0', `ignored port 4000 must never receive a HEAD / probe (got ${count} connection(s))`);
	} finally {
		await devc.page.close().catch(() => {});
	}
});
