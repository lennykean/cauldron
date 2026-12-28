// An extension that watches files by a glob pattern hears about them even when more than 100 folders change at once.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, until } from './harness.mjs';
import { make } from './made.mjs';

const folder = '/workspaces/shop';
const watcher = make('watcher', {
	activationEvents: ['onStartupFinished'],
	contributes: { commands: [{ command: 'watcher.events', title: 'Watcher events' }, { command: 'watcher.clear', title: 'Clear events' }] },
}, `
const { RelativePattern, commands, window, workspace } = require('vscode');
const seen = [];
exports.activate = ({ subscriptions }) => {
	const item = window.createStatusBarItem();
	const record = (kind, uri) => {
		const entry = kind + ' ' + uri.path;
		seen.push(entry);
		item.text = 'Watched: ' + seen.length + ' (' + entry + ')';
		item.show();
	};
	const watch = pattern => {
		const w = workspace.createFileSystemWatcher(pattern);
		subscriptions.push(w, w.onDidCreate(u => record('create', u)), w.onDidChange(u => record('change', u)), w.onDidDelete(u => record('delete', u)));
	};
	watch('**/.prettierrc');
	watch(new RelativePattern(workspace.workspaceFolders[0], '**/*.rule'));
	watch(new RelativePattern('/tmp/watched-dir', '*'));
	subscriptions.push(
		item,
		commands.registerCommand('watcher.events', () => seen.slice()),
		commands.registerCommand('watcher.clear', () => { seen.length = 0; }),
	);
	window.showInformationMessage('Watcher is ready');
};
`);

let home, shop, store;

before(async () => {
	store = await desktopExtensions([watcher]);
	home = await openPage({ address: '', folder: process.env.PAGE, args: store.args, prepare: store.prepare });
	shop = await openProject(home, {
		'readme.txt': 'hello\n',
		'.seed/oldcfg/.prettierrc': '{"tabWidth":4}\n',
		'packages/gone/.prettierrc': '{"bye":true}\n',
	});
	await home.exec('shop-dev', `touch -t 202001010000 ${folder}/.seed/oldcfg/.prettierrc && mkdir -p /tmp/watched-dir/nested && echo init > /tmp/watched-dir/initial.cfg && echo deep > /tmp/watched-dir/nested/deep.cfg`);
	await store.install(shop, watcher);
	await until('the watcher extension', async () => (await shop.text('.notifications-toasts')).includes('Watcher is ready'), 30_000);
});

after(async () => {
	if (shop && process.env.SHOTS) await shop.screenshot(join(process.env.SHOTS, 'watching.png')).catch(() => {});
	await home?.close();
	store?.close();
});

const events = () => shop.command('watcher.events');
const sees = (wanted, timeout = 15_000) => {
	let last = [];
	return until(wanted, async () => {
		last = await events();
		return last.includes(wanted);
	}, timeout).catch(error => { throw new Error(`${error.message}. Events: ${JSON.stringify(last)}`); });
};

test('hears created files matching string and relative patterns during a >100 folder burst', async () => {
	await shop.command('watcher.clear');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p packages/app $(seq -f 'node_modules/%g/lib' 400) && echo '{"semi":false}' > packages/app/.prettierrc && echo 'r1' > packages/app/a.rule`);
	await sees(`create ${folder}/packages/app/.prettierrc`);
	await sees(`create ${folder}/packages/app/a.rule`);
});

test('hears modified and deleted files during >100 folder bursts', async () => {
	await shop.command('watcher.clear');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p $(seq -f 'node_modules/m%g/lib' 150) && echo '{"semi":true}' > packages/app/.prettierrc`);
	await sees(`change ${folder}/packages/app/.prettierrc`);

	await shop.command('watcher.clear');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p $(seq -f 'node_modules/d%g/lib' 150) && rm packages/app/.prettierrc`);
	await sees(`delete ${folder}/packages/app/.prettierrc`);
});

test('hears files with old timestamps inside a moved-in folder during a >100 folder burst', async () => {
	await shop.command('watcher.clear');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p $(seq -f 'node_modules/v%g/lib' 150) && mv .seed/oldcfg packages/moved`);
	await sees(`create ${folder}/packages/moved/.prettierrc`);
});

test('reports a new file saved through a temporary file as created, not changed', async () => {
	await shop.command('watcher.clear');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p packages/atomic && : > packages/atomic/.prettierrc && echo '{"semi":false}' > packages/atomic/.prettierrc.tmp && mv packages/atomic/.prettierrc.tmp packages/atomic/.prettierrc`);
	await sees(`create ${folder}/packages/atomic/.prettierrc`);
});

test('a shallow watcher outside the workspace hears exact direct children and skips deeper files', async () => {
	await shop.command('watcher.clear');
	await home.exec('shop-dev', 'echo v1 > /tmp/watched-dir/state.cfg && echo deeper > /tmp/watched-dir/nested/deep.cfg');
	await sees('create /tmp/watched-dir/state.cfg');
	assert.ok(!(await events()).some(entry => entry.includes('deep.cfg')), `shallow watcher saw nested file: ${JSON.stringify(await events())}`);

	await shop.command('watcher.clear');
	await home.exec('shop-dev', 'echo v2 > /tmp/watched-dir/state.cfg');
	await sees('change /tmp/watched-dir/state.cfg');

	await shop.command('watcher.clear');
	await home.exec('shop-dev', 'rm /tmp/watched-dir/state.cfg');
	await sees('delete /tmp/watched-dir/state.cfg');
});

test('still hears a 2020-mtime file and a deleted file when 20,000 entries overflow one batch', async (t) => {
	// Make a single deep non-excluded chain (1,200 sequential levels, ~2.4 KB path < PATH_MAX) so #walkMoved
	// cannot parallelize with READ_CONCURRENCY=8 and stays busy past filler + burst while the stream window fills.
	const depth = Array.from({ length: 1200 }, () => 'a').join('/');
	await home.exec('shop-dev', `cd ${folder} && mkdir -p .seed/walk/${depth} && echo '{}' > .seed/walk/${depth}/.prettierrc`);
	await shop.command('watcher.clear');
	const sawOverflow = await home.page.evaluate(async (base) => {
		const { files } = globalThis.testEngine.cauldron;
		const place = { container: 'shop-dev' };
		const encoder = new TextEncoder();
		const tarEntry = (name, content, mtime) => {
			const data = encoder.encode(content);
			const blocks = 1 + Math.ceil(data.length / 512);
			const buf = new Uint8Array(blocks * 512);
			buf.set(encoder.encode(name), 0);
			buf.set(encoder.encode('0000644\0'), 100);
			buf.set(encoder.encode('0000000\0'), 108);
			buf.set(encoder.encode('0000000\0'), 116);
			buf.set(encoder.encode(data.length.toString(8).padStart(11, '0') + '\0'), 124);
			buf.set(encoder.encode(mtime.toString(8).padStart(11, '0') + '\0'), 136);
			buf.fill(32, 148, 156);
			buf[156] = 48; // '0' regular file
			buf.set(encoder.encode('ustar\x0000'), 257);
			let sum = 0;
			for (let i = 0; i < 512; i++) sum += buf[i];
			buf.set(encoder.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
			buf.set(data, 512);
			return buf;
		};
		const buildTar = (entries) => {
			const parts = entries.map(([name, content, mtime]) => tarEntry(name, content, mtime));
			const total = parts.reduce((n, p) => n + p.length, 0) + 1024;
			const out = new Uint8Array(total);
			let at = 0;
			for (const p of parts) { out.set(p, at); at += p.length; }
			return out;
		};
		const nowSec = Math.floor(Date.now() / 1000);
		// ~650 KB of JSON saturates jsonLines (1 line) + textLines (1 line) + 256 KB Incoming window
		// while container-tools walks packages/walk, so burst + delete then overflow one kernel batch.
		const pad = 'a'.repeat(50);
		const filler = buildTar(Array.from({ length: 4_500 }, (_, i) => [`node_modules/fill-${pad}/d-${Math.floor(i / 200)}/p-${i}.js`, '', nowSec]));
		const burst = buildTar([
			...Array.from({ length: 20_000 }, (_, i) => [`node_modules/ov/d${Math.floor(i / 200)}/f-${i}.js`, '', nowSec]),
			['packages/overflow/.prettierrc', '{"semi":false}\n', 1577836800], // 2020-01-01T00:00:00Z
		]);
		const streamOf = (bytes) => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
		// Independent follower that stays unread until the burst ends so we confirm the kernel itself hit overflow with deleted.
		const probe = (await files.changes(place, { files: true })).getReader();
		await probe.read(); // initial {"entries":[]}
		const t0 = Date.now();
		// Trigger a moved-directory walk and wait one poll interval (150 ms) so container-tools enters #walkMoved before the burst.
		await files.move(place, `${base}/.seed/walk`, `${base}/packages/walk`);
		await new Promise((resolve) => setTimeout(resolve, 250));
		const t1 = Date.now();
		await files.unpack(place, base, streamOf(filler));
		const t2 = Date.now();
		await Promise.all([
			files.unpack(place, base, streamOf(burst)),
			files.remove(place, `${base}/packages/gone/.prettierrc`),
		]);
		const t3 = Date.now();
		let probeLine;
		let linesRead = 0;
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline && linesRead < 500) {
			const { value, done } = await Promise.race([
				probe.read(),
				new Promise((resolve) => setTimeout(() => resolve({ done: true }), Math.max(100, deadline - Date.now()))),
			]);
			if (done) break;
			linesRead++;
			if (value?.entries === null) { probeLine = value; break; }
		}
		await probe.cancel();
		return { probeLine, linesRead, fillerMs: t2 - t1, burstMs: t3 - t2, totalMs: t3 - t0 };
	}, folder);
	const afterBurst = await events();
	t.diagnostic(`kernel probe after ${sawOverflow.linesRead} lines: entries=${JSON.stringify(sawOverflow.probeLine?.entries)} deletedCount=${sawOverflow.probeLine?.deleted?.length ?? 'omitted'} fillerMs=${sawOverflow.fillerMs} burstMs=${sawOverflow.burstMs} walkDone=${afterBurst.some(e => e.includes('/packages/walk/'))}`);
	assert.equal(sawOverflow.probeLine?.entries, null, '20,000 entries in one batch must overflow the kernel list');
	assert.ok(sawOverflow.probeLine?.deleted?.includes(`${folder}/packages/gone/.prettierrc`), `deleted list must include gone/.prettierrc: ${JSON.stringify(sawOverflow.probeLine?.deleted?.slice(0, 5))}`);
	let last = [];
	await until(`event for 2020-mtime ${folder}/packages/overflow/.prettierrc, /tmp/watched-dir/initial.cfg, and delete ${folder}/packages/gone/.prettierrc`, async () => {
		last = await events();
		return last.some(entry => entry.endsWith(` ${folder}/packages/overflow/.prettierrc`))
			&& last.some(entry => entry.endsWith(' /tmp/watched-dir/initial.cfg'))
			&& last.includes(`delete ${folder}/packages/gone/.prettierrc`);
	}, 60_000).catch(error => { throw new Error(`${error.message}. Events: ${JSON.stringify(last)}`); });
});
