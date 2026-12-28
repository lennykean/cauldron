// Two worktrees and one small source archive. Exercise setup, git apply, publication and assembly offline.
// Stand-ins for pnpm, gulp and the host record which job's source they actually saw.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { narrowScript } from '../scripts/files.mjs';
import { root, vscodeVersion } from '../scripts/paths.mjs';

const read = file => fs.readFileSync(file, 'utf8');
const mkdir = dir => fs.mkdirSync(dir, { recursive: true });
function write(file, text = '') {
	mkdir(dirname(file));
	fs.writeFileSync(file, text);
}

const barrier = `
function pause(name) {
	const file = process.env.CONTROL + '/' + name;
	fs.writeFileSync(file, '');
	const end = Date.now() + 8000;
	while (!fs.existsSync(file + '.go')) {
		if (Date.now() > end) throw new Error('No release for ' + name);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
}`;
const markers = `
function markers(dir) {
	return ['tag', 'extra', 'overlay'].map(f => fs.readFileSync(dir + '/' + f, 'utf8').trim()).join('/');
}`;
const gulp = `
const fs = require('node:fs');
${barrier}
${markers}
if (process.argv.includes('compile-extensions-build')) process.exit(0);
const first = markers('.');
if (process.env.HOLD) pause('gulp-' + process.env.TAG);
for (const folder of ['node_modules', 'extensions', 'out']) fs.mkdirSync('../vscode-web/' + folder, {recursive: true});
fs.writeFileSync('../vscode-web/out/markers', first + ' then ' + markers('.'));
for (const name of ['out', 'extensions']) fs.writeFileSync('../vscode-web/' + name + '/generation', process.env.TAG);
`;

// Stop at the exact instruction under test. A timeout alone never counts as evidence of exclusion.
const hooks = `
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
if (process.env.SHORT || process.env.FREE_BYTES) fs.statfsSync = (dir, options) => {
	if (!options.bigint || !dir.endsWith('builds')) throw new Error('Wrong capacity query');
	const freed = 6 - fs.statSync(process.env.CONTROL + '/disk-blocks').nlink;
	if (process.env.FREE_BYTES) return { bsize: 1n, bavail: BigInt(process.env.FREE_BYTES) + BigInt(freed) };
	return { bsize: 4096n, bavail: 9765625n - BigInt(process.env.SHORT) + BigInt(freed), bfree: 100000000n };
};
if (process.env.STOP === 'no-lock') DatabaseSync.prototype.exec = () => { throw new Error('Unexpected lock on cache hit'); };
globalThis.fetch = () => { throw new Error('Unexpected download'); };
${barrier}
const { linkSync, cpSync, rmSync, readFileSync, readdirSync, existsSync, renameSync, statSync } = fs;
if (process.env.STOP === 'prune') fs.renameSync = (from, to) => {
	if (!to.includes('retired-builds') && !from.includes('evict-')) return renameSync(from, to);
	pause('pruning');
	try { renameSync(from, to); }
	finally { pause('window'); }
};
if (process.env.STOP === 'eviction') fs.renameSync = (from, to) => {
	renameSync(from, to);
	if (to.includes('retired-builds')) pause('retired');
};
if (process.env.STOP === 'fail') fs.renameSync = (from, to) => {
	if (from.endsWith('vscode-web')) throw new Error('Cannot publish fixture');
	renameSync(from, to);
};
if (process.env.STOP === 'stamp') fs.readFileSync = (file, ...options) => {
	if (String(file).endsWith('built-by.ts')) pause('stamp');
	return readFileSync(file, ...options);
};
if (['publish', 'packs'].includes(process.env.STOP)) fs.renameSync = (from, to) => {
	if (process.env.STOP === 'packs' ? to.includes('extensions-') && from === to + '.new' : from.endsWith('vscode-web')) pause('retired');
	renameSync(from, to);
};
if (process.env.STOP === 'hit') {
	const watch = original => (file, ...args) => {
		const found = original(file, ...args);
		if (found && String(file).includes('builds/') && !existsSync(process.env.CONTROL + '/hit')) pause('hit');
		return found;
	};
	fs.existsSync = watch(existsSync);
	fs.statSync = watch(statSync);
}
if (process.env.STOP === 'link') fs.readdirSync = (file, options) => {
	if (file.endsWith('extensions')) pause('linked-out');
	return readdirSync(file, options);
};
if (process.env.OWNER === 'other' || process.env.READER) process.kill = (pid, signal) => {
	if (pid !== Number(process.env.READER || process.ppid) || signal !== 0) throw new Error('Unexpected owner check');
	throw Object.assign(new Error('Fixture owner belongs to another user'), { code: 'EPERM' });
};
if (process.env.STOP === 'claim') fs.linkSync = (from, to) => {
	linkSync(from, to);
	if (to.endsWith('build.lock')) pause('claimed');
};
if (process.env.STOP === 'patch') fs.cpSync = (from, to, options) => {
	cpSync(from, to, options);
	if (from.endsWith('overlay')) pause('copied');
};
if (process.env.STOP === 'unlink') fs.rmSync = (file, options) => {
	if (file.endsWith('build.lock')) pause('unlink');
	rmSync(file, options);
};
`;

function change(file, text) {
	return `diff --git a/${file} b/${file}
--- a/${file}
+++ b/${file}
@@ -1 +1 @@
-BASE
+${text}
`;
}

function jobs(t) {
	const tmp = fs.mkdtempSync(join(os.tmpdir(), 'editor-build-'));
	const running = [];
	t.after(async () => {
		for (const name of ['claimed', 'copied', 'unlink', 'gulp-A', 'gulp-B', 'linked-out', 'hit', 'retired', 'stamp', 'pruning', 'window', 'preflight', 'rechecked']) release(name);
		await Promise.all(running);
		fs.rmSync(tmp, { recursive: true, force: true });
	});
	const has = name => fs.existsSync(join(tmp, name));
	const release = name => write(join(tmp, name + '.go'));
	const shared = join(tmp, '.cache/editor'), version = 'vscode-' + vscodeVersion, src = join(shared, version);
	const script = read(join(root, 'scripts/patch.mjs'));
	const files = /const containerFiles = \x60([^\x60]+)\x60/.exec(script)[1].trim().split(/\s+/);
	for (const file of files) write(join(src, 'src/vs', file), "import { hello } from './platform.js';\n");
	const host = 'src/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html';
	const webview = 'src/vs/workbench/contrib/webview/browser/pre/sandboxed.html';
	write(join(src, host), "'sha256-original'<script>42</script>");
	write(join(src, webview), '<meta http-equiv="Content-Security-Policy" content="sample">');
	write(join(src, '.nvmrc'), 'fixture');
	for (const name of ['', 'build', 'remote']) {
		write(join(src, name, 'package.json'), '{"packageManager":"pnpm@11.0.0"}');
		for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.pnpmfile.mjs']) write(join(src, name, file), 'fixture');
	}
	for (const name of ['tag', 'extra']) write(join(src, name), 'BASE\n');
	const archive = join(shared, version + '.tar.gz');
	execFileSync('tar', ['-czf', archive, version], { cwd: shared });
	const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
	write(join(src, 'node_modules/gulp/bin/gulp.js'), gulp);
	write(join(src, 'node_modules/gulp/package.json'), '{}');
	write(join(tmp, 'hooks.mjs'), hooks);
	write(join(shared, 'extensions-' + vscodeVersion, 'built-by.ts'), 'fixture');
	write(join(shared, 'extensions-' + vscodeVersion, 'generation'), 'A');
	const pnpm = join(shared, 'tools/node_modules/pnpm');
	write(join(pnpm, 'package.json'), '{"version":"11.0.0"}');
	write(join(pnpm, 'bin/pnpm.mjs'), `
		import fs from 'node:fs';
		const dir = process.env.CONTROL;
		if (fs.existsSync(dir + '/gulp-A') && !fs.existsSync(dir + '/gulp-A.go')) throw new Error('Install during compile');
		if (process.env.FAIL && process.cwd().endsWith('build')) throw new Error('Stopped halfway through install');
		fs.mkdirSync('node_modules/.pnpm', { recursive: true });
		fs.writeFileSync('node_modules/.modules.yaml', 'fixture');
		const roots = fs.existsSync('.nvmrc') ? ['node_modules', 'extensions/node_modules'] : ['node_modules'];
		for (const root of roots) {
			fs.mkdirSync(root + '/@fixture/module', { recursive: true });
			fs.writeFileSync(root + '/@fixture/module/package.json', '{}');
		}
		console.log('Installed in', process.cwd(), 'with', process.env.PNPM_HOME);
	`);
	for (const tag of ['A', 'B']) {
		const job = join(tmp, tag);
		for (const file of ['tools/cache.ts', 'tools/chrome.ts', 'editor/scripts']) {
			fs.cpSync(join(root, '..', file), join(job, file), { recursive: true });
		}
		const archiveScript = join(job, 'editor/scripts', fs.existsSync(join(job, 'editor/scripts/source.mjs')) ? 'source.mjs' : 'setup.mjs');
		write(archiveScript, read(archiveScript).replace(/const sha256 = '[a-f0-9]+';/, `const sha256 = '${digest}';`));
		write(join(job, 'editor/scripts/node.mjs'), 'export const vscodeNode = () => process.execPath;');
		write(join(job, 'editor/patches/01.patch'), change('tag', tag) + (tag === 'A' ? change('extra', 'A-only') : ''));
		write(join(job, 'editor/overlay/overlay'), tag + '-overlay');
		if (tag === 'A') write(join(job, 'editor/overlay/only-in-A'), tag);
		for (const name of [host, webview]) write(join(job, 'editor/overlay', name), read(join(src, name)));
		write(join(job, 'extension/extension-packs/build.ts'), 'fixture');
		write(join(job, 'extension/extension-packs/src/pack.ts'), 'export {};');
		mkdir(join(job, 'editor/overlay/src/vs/code/browser/installedExtensions'));
		write(join(job, 'node/host/build.ts'), `import fs from 'node:fs';\n${markers}\nexport const buildHost = markers;`);
		write(join(job, 'node/node_modules/.package-lock.json'), '{}');
		write(join(job, 'node/package.json'), '{"scripts":{"build":"node --version"}}');
		for (const name of ['node-24.js', 'node-24.LICENSE.txt']) write(join(job, 'node/dist', name));
		for (const name of ['vscode-LICENSE.txt', 'page/webview/sample', 'page/open-editor.ts']) write(join(job, 'editor', name));
		for (const name of ['tests/extension', 'page']) write(join(job, 'editor', name, 'manifest.json'), '{}');
	}

	function start(tag, script = 'build', env = {}, ...args) {
		const cwd = join(tmp, tag);
		const child = spawn(process.execPath, ['--import', pathToFileURL(join(tmp, 'hooks.mjs')).href, 'editor/scripts/' + script + '.mjs', ...args], {
			cwd, timeout: 12000, env: { PATH: process.env.PATH, HOME: tmp, CAULDRON_MAIN: tmp, CAULDRON_CHROME: process.execPath, TAG: tag, CONTROL: tmp, ...env }
		});
		let log = '';
		for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => log += chunk);
		const done = once(child, 'close');
		running.push(done);
		async function until(condition) {
			const end = Date.now() + 6000;
			while (!condition(log)) {
				assert.ok(child.exitCode === null && !child.signalCode && Date.now() < end, `${tag} ${script}: missing ${condition}\n${log}`);
				await setTimeout(10);
			}
			return log;
		}
		async function finish(code = 0, signal = null) {
			assert.deepEqual(await done, [code, signal], log);
			return log;
		}
		async function kill(at) {
			await until(() => has(at));
			child.kill('SIGKILL');
			await finish(null, 'SIGKILL');
		}
		return { finish, until, kill, pid: child.pid };
	}
	function check(tag) {
		const out = join(tmp, tag, 'editor/dist/editor/vscode/out');
		const expected = tag === 'A' ? 'A/A-only/A-overlay' : 'B/BASE/B-overlay';
		assert.equal(read(join(out, 'markers')), expected + ' then ' + expected);
		assert.equal(read(join(out, 'vs/cauldron/extension-host.js')), expected);
	}
	return { tmp, src, archive, shared, has, release, start, check };
}

test('only Seattle limits Go during the full editor compile', async t => {
	const { tmp, src, start, check } = jobs(t);
	const log = label => `console.log('${label}', process.env.GOMEMLIMIT ?? 'unset', process.env.GOGC ?? 'unset');`;
	const file = join(src, 'node_modules/gulp/bin/gulp.js');
	write(file, log('Gulp') + read(file));
	// The other npm build runs before the editor, in the same job and parent.
	write(join(tmp, 'A/node/package.json'), JSON.stringify({ type: 'module', scripts: { build: 'node other.cjs' } }));
	write(join(tmp, 'A/node/other.cjs'), log('Other'));
	const host = join(tmp, 'A/node/host/build.ts');
	write(host, log('Host') + read(host));
	const inherited = { GOMEMLIMIT: '400MiB', GOGC: '85' };
	for (const [runner, platform, limit] of [
		['', 'darwin', '400MiB 85'],
		['', 'linux', '400MiB 85'],
		['another', 'linux', '400MiB 85'],
		['seattle', 'darwin', '400MiB 85'],
		['seattle', 'linux', '2200MiB 50'],
	]) {
		write(join(tmp, 'hooks.mjs'), hooks + `\nObject.defineProperty(process, 'platform', {value: '${platform}'});`);
		const out = await start('A', 'build', { ...seattle, ...inherited, CAULDRON_RUNNER: runner }, '--force').finish();
		assert.match(out, /Other 400MiB 85/, out);
		assert.ok(out.includes('Gulp ' + limit) && out.includes('Host ' + limit), out);
		t.diagnostic([runner || 'unmarked', platform, ...out.match(/^(?:Other|Gulp|Host) .*$/gm)].join(' '));
		check('A');
	}
	const hit = await start('A', 'build', { ...seattle, CAULDRON_RUNNER: 'seattle' }).finish();
	assert.match(hit, /Other unset unset/);
	assert.match(hit, /VS Code is built already/);
	assert.doesNotMatch(hit, /Gulp |Host /);
});

test('setup cannot install into another build, but cached assembly stays available', async t => {
	const { tmp, has, release, start, check } = jobs(t);
	const wait = /^VS Code source lock wait: (\d+) ms$/gm;
	const cold = await start('B').finish();
	assert.equal(cold.match(wait)?.length, 1, cold);
	const a = start('A', 'build', { HOLD: '1' });
	await a.until(() => has('gulp-A'));
	const setup = start('B', 'setup');
	await setup.until(log => log.includes('Waiting for it') || log.includes('pnpm install'));
	const warm = await start('B').finish();
	assert.match(warm, /built already/);
	assert.doesNotMatch(warm, wait);
	check('B');
	assert.doesNotMatch(await start('B', 'assemble').finish(), wait);
	check('B');
	release('gulp-A');
	await a.finish();
	check('A');
	const ready = await setup.finish();
	const times = [...ready.matchAll(wait)];
	assert.equal(times.length, 1, ready);
	assert.ok(Number(times[0][1]) > 0, ready);
	const installs = ready.split('\n').filter(line => line.startsWith('Installed in'));
	assert.equal(installs.length, 3);
	for (const line of installs) assert.ok(line.endsWith(join(tmp, '.cache/editor/xdg/pnpm-home')), line);
});

test('two waiters cannot both take over a killed build', async t => {
	const { has, release, start, check } = jobs(t);
	await start('A', 'build', { STOP: 'claim' }).kill('claimed');
	const b = start('B', 'build', { STOP: 'unlink', HOLD: '1' });
	await b.until(() => has('unlink'));
	const a = start('A', 'build', { HOLD: '1' });
	await a.until(log => has('gulp-A') || log.includes('Waiting for it'));
	release('unlink');
	await b.until(() => has('gulp-B'));
	release('gulp-B');
	await b.finish();
	check('B');
	release('gulp-A');
	await a.finish();
	check('A');
});

test('a killed patch leaves neither edits nor added files in the next build', async t => {
	const { src, archive, shared, start, check } = jobs(t);
	await start('A', 'build', { STOP: 'patch' }).kill('copied');
	assert.equal(read(join(src, 'only-in-A')), 'A');
	const original = fs.readFileSync(archive);
	const journal = join(shared, 'patching.json');
	write(join(shared, 'patched.json'), '{"hash":');
	fs.appendFileSync(archive, 'wrong archive');
	assert.match(await start('B').finish(1), /not the expected file/);
	assert.ok(fs.existsSync(journal));
	write(archive, original);
	await start('B').finish();
	check('B');
	assert.ok(!fs.existsSync(join(src, 'only-in-A')));
	assert.ok(!fs.existsSync(journal));
});

test('a second patch that fails is reported and the next build starts clean', async t => {
	const { tmp, start, check } = jobs(t);
	write(join(tmp, 'A/editor/patches/02.patch'), change('tag', 'bad'));
	assert.match(await start('A').finish(1), /02\.patch failed/);
	await start('B').finish();
	check('B');
});

for (const owner of ['empty', 'other']) {
	test('a stale legacy lock does not stop setup: ' + owner, async t => {
		const { shared, start } = jobs(t);
		const marker = join(shared, 'build.lock');
		write(marker, owner === 'empty' ? '' : String(process.pid));
		assert.match(await start('A', 'setup', { OWNER: owner }).finish(), /Ready/);
		assert.ok(!fs.existsSync(marker));
	});
}

const installed = log => assert.equal(log.match(/^Installed in/gm)?.length, 3, log);
function reused(log) {
	assert.match(log, /already installed/);
	assert.doesNotMatch(log, /source lock wait|pnpm install|Waiting for it/);
}

test('an unchanged setup and cached build both pass a running compile', async t => {
	const { start, has, release, check } = jobs(t);
	installed(await start('A', 'setup').finish());
	await start('B').finish();
	const a = start('A', 'build', { HOLD: '1' });
	await a.until(() => has('gulp-A'));
	const b = start('B', 'setup');
	const progress = await b.until(log => /Waiting for it|already installed|pnpm install/.test(log));
	reused(progress);
	reused(await b.finish());
	await start('B').finish();
	check('B');
	release('gulp-A');
	await a.finish();
});

test('setup checks the archive, tools, lockfiles and installed packages', async t => {
	const { archive, src, shared, start } = jobs(t);
	const setup = () => start('A', 'setup').finish();
	installed(await setup());
	reused(await setup());
	for (const file of [join(src, '.nvmrc'), join(shared, 'tools/node_modules/pnpm/bin/pnpm.mjs'), join(src, 'remote/pnpm-lock.yaml')]) {
		fs.appendFileSync(file, '\n// changed');
		installed(await setup());
	}
	for (const folder of ['build/node_modules', 'remote/node_modules/.pnpm', 'extensions/node_modules/@fixture/module', 'node_modules/@fixture/module']) {
		const dir = join(src, folder);
		fs.rmSync(dir, { recursive: true });
		installed(await setup());
		assert.ok(fs.existsSync(dir), dir);
	}
	const original = fs.readFileSync(archive);
	fs.appendFileSync(archive, 'wrong archive');
	assert.match(await start('B', 'setup').finish(1), /not the expected file/);
	write(archive, original);
	reused(await setup());
});

test('failed setup invalidates the old stamp even if the inputs change back', async t => {
	const { src, start } = jobs(t);
	installed(await start('A', 'setup').finish());
	const lock = join(src, 'build/pnpm-lock.yaml'), prior = read(lock);
	write(lock, 'changed');
	assert.match(await start('A', 'setup', { FAIL: '1' }).finish(1), /Stopped halfway/);
	write(lock, prior);
	installed(await start('B', 'setup').finish());
	reused(await start('A', 'setup').finish());
});

test('the second simultaneous installer checks the result of the first one', async t => {
	const { start, has, release } = jobs(t);
	const first = start('A', 'setup', { STOP: 'claim' });
	await first.until(() => has('claimed'));
	const second = start('B', 'setup');
	await second.until(log => log.includes('Waiting for it'));
	release('claimed');
	installed(await first.finish());
	const log = await second.finish();
	assert.match(log, /already installed/);
	assert.doesNotMatch(log, /pnpm install/);
});

async function publishDuringRead(writer) {
	const progress = await writer.until(log => log.includes('Waiting for readers') || log.includes(' files, '));
	assert.doesNotMatch(progress, /Waiting for readers/);
	await writer.finish();
}

for (const change of ['pruning', 'replacement']) {
	test('assembly survives cache ' + change, async t => {
		const { tmp, shared, has, release, start, check } = jobs(t);
		await start('A').finish();
		const cache = join(shared, 'builds');
		const [key] = fs.readdirSync(cache);
		fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
		// Pause after linking out but before even listing the extensions.
		const web = join(cache, key);
		const args = change === 'replacement' ? [web, join(web, 'out')] : [];
		const reader = start('A', 'assemble', { STOP: 'link' }, ...args);
		await reader.until(() => has('linked-out'));
		await start('C', 'assemble').finish();
		if (change === 'pruning') {
			fs.utimesSync(join(cache, key), 1, 1);
			for (const name of ['recent1', 'recent2', 'recent3']) mkdir(join(cache, name));
		}
		const writer = change === 'pruning' ? start('B') : start('C', 'build', {}, '--force');
		await publishDuringRead(writer);
		release('linked-out');
		await reader.finish();
		check('A');
		const dist = join(tmp, 'A', 'editor/dist/editor/vscode');
		assert.deepEqual(['out', 'extensions'].map(name => read(join(dist, name, 'generation'))), ['A', 'A']);
		if (change === 'pruning') assert.ok(!fs.existsSync(join(cache, key)));
		else assert.equal(read(join(cache, key, 'extensions/generation')), 'C');
	});
}

test('a cache hit stays a hit through assembly, with no unreserved recompile', async t => {
	const { shared, has, release, start, check } = jobs(t);
	await start('A').finish();
	const cache = join(shared, 'builds');
	const [key] = fs.readdirSync(cache);
	fs.utimesSync(join(cache, key), 1, 1);
	for (const name of ['recent1', 'recent2', 'recent3']) mkdir(join(cache, name));
	const reader = start('A', 'build', { STOP: 'hit' });
	await reader.until(() => has('hit'));
	const writer = start('B');
	await publishDuringRead(writer);
	release('hit');
	assert.match(await reader.finish(), /built already/);
	check('A');
});

function changePacks(tmp) {
	write(join(tmp, 'B/extension/extension-packs/build.ts'), `
		import fs from 'node:fs';
		export function packBuiltIns(src, built, out) {
			fs.mkdirSync(out, { recursive: true });
			fs.writeFileSync(out + '/generation', 'B');
		}
	`);
}

test('a stamp read survives retirement between lookup and open', async t => {
	const { tmp, has, release, start } = jobs(t);
	await start('A').finish();
	const reader = start('A', 'assemble', { STOP: 'stamp' });
	await reader.until(() => has('stamp'));
	changePacks(tmp);
	const writer = start('B', 'build', { STOP: 'packs' });
	await writer.until(() => has('retired'));
	release('stamp');
	assert.match(await reader.finish(), /Linking its retained files/);
	assert.equal(read(join(tmp, 'A/editor/dist/editor/vscode/vscode-extensions/generation')), 'A');
	release('retired');
	await writer.finish();
});

test('permission denied checking a live reader preserves its files', async t => {
	const { tmp, has, release, start, check } = jobs(t);
	await start('A').finish();
	fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
	const reader = start('A', 'assemble', { STOP: 'link' });
	await reader.until(() => has('linked-out'));
	await publishDuringRead(start('C', 'build', { READER: String(reader.pid) }, '--force'));
	release('linked-out');
	await reader.finish();
	check('A');
	const dist = join(tmp, 'A/editor/dist/editor/vscode');
	assert.deepEqual(['out', 'extensions'].map(name => read(join(dist, name, 'generation'))), ['A', 'A']);
});

test('desktop packs cannot switch underneath a reader', async t => {
	const { tmp, has, release, start } = jobs(t);
	await start('A').finish();
	const reader = start('A', 'assemble', { STOP: 'link' });
	await reader.until(() => has('linked-out'));
	changePacks(tmp);
	const writer = start('B');
	await publishDuringRead(writer);
	release('linked-out');
	await reader.finish();
	const packed = tag => read(join(tmp, tag, 'editor/dist/editor/vscode/vscode-extensions/generation'));
	assert.equal(packed('A'), 'A');
	assert.equal(packed('B'), 'B');
	assert.match(await start('A', 'assemble').finish(1), /desktop extensions/);
});

test('readers see the old build between renames and the new one after publication', async t => {
	const { tmp, has, release, start } = jobs(t);
	await start('A').finish();
	fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
	const writer = start('C', 'build', { STOP: 'publish' }, '--force');
	await writer.until(() => has('retired'));
	const reader = start('A', 'assemble', { STOP: 'no-lock' });
	await reader.finish();
	const dist = join(tmp, 'A', 'editor/dist/editor/vscode');
	const generations = () => ['out', 'extensions'].map(name => read(join(dist, name, 'generation')));
	assert.deepEqual(generations(), ['A', 'A']);
	release('retired');
	await writer.finish();
	await start('A', 'assemble').finish();
	assert.deepEqual(generations(), ['C', 'C']);
});

test('quick build uses its own output and the latest full build for extensions', async t => {
	const { tmp, src, start, check } = jobs(t);
	await start('A').finish();
	write(join(src, 'build/next/index.ts'), `
		import fs from 'node:fs';
		${markers}
		fs.mkdirSync('out-quick', {recursive: true});
		fs.writeFileSync('out-quick/markers', markers('.') + ' then ' + markers('.'));
	`);
	await start('B', 'build', {}, '--quick').finish();
	check('B');
	assert.equal(read(join(tmp, 'B/editor/dist/editor/vscode/extensions/generation')), 'A');
});

for (const failure of ['failed', 'killed']) {
	test('a ' + failure + ' replacement retains the previous complete build', async t => {
		const { tmp, start, check } = jobs(t);
		await start('A').finish();
		fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
		const writer = start('C', 'build', { STOP: failure === 'failed' ? 'fail' : 'publish' }, '--force');
		if (failure === 'failed') assert.match(await writer.finish(1), /Cannot publish fixture/);
		else await writer.kill('retired');
		await start('A', 'assemble').finish();
		check('A');
		const dist = join(tmp, 'A', 'editor/dist/editor/vscode');
		assert.deepEqual(['out', 'extensions'].map(name => read(join(dist, name, 'generation'))), ['A', 'A']);
		await start('C', 'build', {}, '--force').finish();
		await start('A', 'assemble').finish();
		assert.deepEqual(['out', 'extensions'].map(name => read(join(dist, name, 'generation'))), ['C', 'C']);
	});
}

test('cached build and standalone assembly take no lock during a stopped setup', async t => {
	const { has, release, start, check } = jobs(t);
	await start('A').finish();
	const setup = start('B', 'setup', { STOP: 'claim' });
	await setup.until(() => has('claimed'));
	assert.match(await start('A', 'build', { STOP: 'no-lock' }).finish(), /built already/);
	check('A');
	await start('A', 'assemble', { STOP: 'no-lock' }).finish();
	check('A');
	release('claimed');
	await setup.finish();
});

test('a killed reader cannot keep old generations after the next publication', async t => {
	const { tmp, shared, has, start } = jobs(t);
	await start('A').finish();
	fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
	const reader = start('A', 'assemble', { STOP: 'link' });
	await reader.until(() => has('linked-out'));
	await publishDuringRead(start('C', 'build', {}, '--force'));
	const old = join(shared, 'retired-builds');
	assert.ok(fs.existsSync(old) && fs.readdirSync(old).length, 'The active reader lost its generation');
	await reader.kill('linked-out');
	await start('B').finish();
	assert.ok(!fs.existsSync(old) || fs.readdirSync(old).length === 0);
});

// Each simulated release of one block requires an actual unlink, not just moving the directory.
function olderBuilds(shared, tmp) {
	const cache = join(shared, 'builds');
	const [first] = fs.readdirSync(cache);
	const marker = join(tmp, 'disk-blocks');
	write(marker);
	for (const [index, key] of [first, 'two', 'three', 'four', 'five'].entries()) {
		const dir = join(cache, key);
		mkdir(dir);
		fs.linkSync(marker, join(dir, 'block'));
		fs.utimesSync(dir, index + 1, index + 1);
	}
	return { cache, first, left: () => fs.readdirSync(cache), deleted: () => 6 - fs.statSync(marker).nlink };
}

const seattle = { CAULDRON_EDITOR_FREE_GB: process.env.CAULDRON_EDITOR_FREE_GB ?? '40' };

test('retention defaults to four without a runner policy', async t => {
	const { shared, tmp, start } = jobs(t);
	await start('A').finish();
	const { left, deleted } = olderBuilds(shared, tmp);
	await start('B').finish();
	assert.equal(left().length, 4);
	assert.equal(deleted(), 2);
});

test('retention keeps six at the free space threshold and above', async t => {
	const { shared, tmp, start } = jobs(t);
	await start('A').finish();
	const { left, deleted } = olderBuilds(shared, tmp);
	await start('B', 'build', { ...seattle, SHORT: '0' }).finish();
	assert.equal(left().length, 6);
	assert.equal(deleted(), 0);
	await start('B', 'build', { ...seattle, SHORT: '-1' }, '--force').finish();
	assert.equal(left().length, 6);
	assert.equal(deleted(), 0);
	await start('B', 'build', { ...seattle, FREE_BYTES: '39999999999' }, '--force').finish();
	assert.equal(left().length, 5);
	assert.equal(deleted(), 1);
});

test('retention counts standalone restore as use and stops after freeing enough', async t => {
	const { shared, tmp, start } = jobs(t);
	await start('A').finish();
	const { cache, first, left, deleted } = olderBuilds(shared, tmp);
	await start('A', 'assemble', seattle).finish();
	assert.ok(fs.statSync(join(cache, first)).mtimeMs > 5000);
	await start('B', 'build', { ...seattle, SHORT: '2' }).finish();
	assert.equal(deleted(), 2);
	assert.equal(left().length, 4);
	assert.ok(left().includes(first) && !left().includes('two') && !left().includes('three'));
});

test('retention passes over a live reader when picking the oldest build', async t => {
	const { shared, tmp, start, has, release, check } = jobs(t);
	await start('A').finish();
	const { first, left, deleted } = olderBuilds(shared, tmp);
	const reader = start('A', 'assemble', { ...seattle, STOP: 'link' });
	await reader.until(() => has('linked-out'));
	await publishDuringRead(start('B', 'build', { ...seattle, SHORT: '1' }));
	assert.ok(left().includes(first) && !left().includes('two'));
	assert.equal(deleted(), 1);
	release('linked-out');
	await reader.finish();
	check('A');
});

test('retention conservatively keeps all keys during an anonymous reader', async t => {
	const { shared, tmp, start } = jobs(t);
	await start('A').finish();
	const { left, deleted } = olderBuilds(shared, tmp);
	const pins = join(shared, 'build-readers');
	const old = join(pins, process.pid + '-anonymous');
	fs.linkSync(join(pins, 'count'), old);
	const log = await start('B', 'build', { ...seattle, SHORT: '1' }).finish();
	assert.equal(left().length, 6);
	assert.equal(deleted(), 0);
	assert.match(log, /free space/);
	fs.unlinkSync(old);
});

test('retention catches a restore pin between the scan and rename, without aging a check', async t => {
	const { shared, tmp, start, has, release, check } = jobs(t);
	await start('A').finish();
	const { cache, first, left, deleted } = olderBuilds(shared, tmp);
	write(join(tmp, 'A/editor/scripts/preflight.mjs'), `
		import fs from 'node:fs';
		import { join } from 'node:path';
		import { buildsDir } from './paths.mjs';
		import { assemble } from './assemble.mjs';
		import { pinBuild, readPublished } from './published.mjs';
		${barrier}
		const web = join(buildsDir, '${first}');
		const release = pinBuild(web);
		try {
			if (!readPublished(web, dir => fs.existsSync(join(dir, 'out')))) throw new Error('Missing build');
			pause('preflight');
			if (!readPublished(web, dir => fs.existsSync(join(dir, 'out')))) throw new Error('Lost a pinned build');
			pause('rechecked');
			assemble(web);
		} finally {
			release();
		}
	`);
	const pins = join(shared, 'build-readers');
	const other = join(pins, process.pid + '-other.three');
	fs.linkSync(join(pins, 'count'), other);
	const writer = start('B', 'build', { ...seattle, SHORT: '1', STOP: 'prune' });
	await writer.until(() => has('pruning'));
	const reader = start('A', 'preflight', seattle);
	await reader.until(() => has('preflight'));
	// Same link count as the writer saw, but the reader now needs a different key.
	fs.unlinkSync(other);
	release('pruning');
	await writer.until(() => has('window'));
	release('preflight');
	await reader.until(() => has('rechecked'));
	release('window');
	await publishDuringRead(writer);
	assert.ok(left().includes(first) && !left().includes('two'));
	assert.equal(deleted(), 1);
	assert.equal(fs.statSync(join(cache, first)).mtimeMs, 1000);
	release('rechecked');
	await reader.finish();
	check('A');
	assert.ok(fs.statSync(join(cache, first)).mtimeMs > 5000);
});

test('retention recovers the previous complete build after a killed eviction', async t => {
	const { shared, tmp, start, check } = jobs(t);
	await start('A').finish();
	const { first, left } = olderBuilds(shared, tmp);
	await start('B', 'build', { ...seattle, SHORT: '1', STOP: 'eviction' }).kill('retired');
	assert.ok(!left().includes(first));
	assert.match(await start('A', 'build', seattle).finish(), /built already/);
	check('A');
});

test('retention protects the latest four at 15 GB, including an older pinned reader separately', async t => {
	const { shared, tmp, start, has, release, check } = jobs(t);
	await start('A').finish();
	const { first, left, deleted } = olderBuilds(shared, tmp);
	const reader = start('A', 'assemble', { ...seattle, STOP: 'link' });
	await reader.until(() => has('linked-out'));
	const log = await start('B', 'build', { ...seattle, FREE_BYTES: '15000000000' }).finish();
	assert.equal(deleted(), 1);
	assert.equal(left().length, 5);
	assert.ok([first, 'three', 'four', 'five'].every(key => left().includes(key)));
	assert.match(log, /40 GB.*newest four/);
	assert.doesNotMatch(log, /below 15 GB/);
	release('linked-out');
	await reader.finish();
	check('A');
});

test('retention stops dropping recent builds as soon as 15 GB are free', async t => {
	const { shared, tmp, start, check } = jobs(t);
	await start('A').finish();
	const { left, deleted } = olderBuilds(shared, tmp);
	const log = await start('B', 'build', { ...seattle, FREE_BYTES: '14999999997' }).finish();
	assert.equal(deleted(), 3);
	assert.equal(left().length, 3);
	assert.ok(left().includes('four') && left().includes('five'));
	assert.match(log, /below 15 GB/);
	check('B');
});

test('retention protects active and fresh builds even below 15 GB', async t => {
	const { shared, tmp, start, has, release, check } = jobs(t);
	await start('A').finish();
	const { first, left, deleted } = olderBuilds(shared, tmp);
	const reader = start('A', 'assemble', { ...seattle, STOP: 'link' });
	await reader.until(() => has('linked-out'));
	const log = await start('B', 'build', { ...seattle, FREE_BYTES: '14000000000' }).finish();
	assert.equal(deleted(), 4);
	assert.equal(left().length, 2);
	assert.ok(left().includes(first));
	assert.match(log, /below 15 GB.*fresh build.*in use/);
	release('linked-out');
	await reader.finish();
	check('A');
	check('B');
});

test('retention keeps completed runner builds by hard link but drops both names on eviction', async t => {
	const { tmp, shared, start } = jobs(t);
	await start('A', 'build', seattle).finish();
	const { cache, first, left } = olderBuilds(shared, tmp);
	const kept = join(shared, 'kept', first);
	const file = dir => join(dir, 'out/generation');
	assert.equal(fs.statSync(file(kept)).ino, fs.statSync(file(join(cache, first))).ino);
	assert.ok(fs.statSync(join(kept, 'node_modules')).isDirectory());
	await start('B', 'build', { ...seattle, SHORT: '1' }).finish();
	assert.ok(!left().includes(first));
	assert.ok(!fs.existsSync(kept));
});

test('retention never substitutes an older kept generation after a forced publication', async t => {
	const { tmp, shared, start } = jobs(t);
	await start('A').finish();
	assert.ok(!fs.existsSync(join(shared, 'kept')));
	const [key] = fs.readdirSync(join(shared, 'builds'));
	await start('A', 'build', seattle, '--force').finish();
	fs.cpSync(join(tmp, 'A'), join(tmp, 'C'), { recursive: true });
	await start('C', 'build', seattle, '--force').finish();
	for (const dir of ['out', 'extensions']) {
		const kept = join(shared, 'kept', key, dir, 'generation');
		assert.equal(read(kept), 'C');
		assert.equal(fs.statSync(kept).ino, fs.statSync(join(shared, 'builds', key, dir, 'generation')).ino);
	}
});

test('retention distinguishes pending restore from a cold build only on a runner', async t => {
	const { shared, start } = jobs(t);
	await start('A', 'build', seattle).finish();
	const dir = join(shared, 'builds');
	const [key] = fs.readdirSync(dir);
	fs.rmSync(join(dir, key), { recursive: true });
	const failed = await start('A', 'build', seattle).finish(1);
	assert.match(failed, new RegExp(key + '.*awaiting restore'));
	assert.doesNotMatch(failed, /VS Code source lock wait/);
	await start('A', 'build').finish();
	assert.ok(fs.existsSync(join(dir, key)));
});

test('a large script has no characters that make the browser keep it with two bytes for each', t => {
	const tmp = fs.mkdtempSync(join(os.tmpdir(), 'editor-narrow-'));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const file = join(tmp, 'a.js'), space = ' '.repeat(1 << 20);
	const narrow = text => (write(file, text), narrowScript('a.js', file));
	const script = narrow('globalThis.found = [/[′❛-❠]/gu, /^[😀-😂]$/u, /ẞé/]' + space);
	assert.ok(!/[^\0-\xff]/.test(script));
	const [quotes, faces, letters] = vm.runInNewContext(script);
	assert.deepEqual(['a′b❜c'.replace(quotes, ''), faces.test('😁'), faces.test('😃'), letters.test('ẞé')], ['abc', true, false, true]);
	assert.equal(narrow('/é/' + space), undefined, 'the build links the file as it is');
	assert.equal(narrow('/❛/'), undefined, 'it is small');
});
