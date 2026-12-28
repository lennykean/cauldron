// All worktrees install packages and compile in the same VS Code source folder.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';
import { hashOfChanges, patchSource } from './patch.mjs';
import { root, vscodeDir, vscodeVersion, workDir } from './paths.mjs';
import { run } from './tools.mjs';

export const sha256 = '065cb1bae23dc8e36a2d3fa00470ed065956768801f1edb816d2ce00c971e33f';
export const archive = path.join(workDir, `vscode-${vscodeVersion}.tar.gz`);

export async function verifyArchive() {
	const h = createHash('sha256');
	await pipeline(fs.createReadStream(archive), h);
	if (h.digest('hex') !== sha256) throw new Error(`${archive} is not the expected file`);
}

const stamp = path.join(workDir, 'patched.json');
const pending = path.join(workDir, 'patching.json');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// Keep the PID for older build scripts. Only the holder of the OS lock may reclaim it.
function claim(lock) {
	const mine = lock + '.new';
	fs.rmSync(mine, { force: true });
	fs.writeFileSync(mine, String(process.pid));
	try {
		fs.linkSync(mine, lock);
		return true;
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
	} finally {
		fs.rmSync(mine);
	}
	let pid;
	try {
		pid = Number(fs.readFileSync(lock, 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
	if (!Number.isSafeInteger(pid) || pid < 0) throw new Error('Invalid build owner in ' + lock);
	try {
		// A complete marker always has a positive PID. Builds sharing a cache run as one user.
		if (pid && pid !== process.pid) {
			process.kill(pid, 0);
			return false;
		}
	} catch (error) {
		if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
	}
	fs.rmSync(lock);
	return claim(lock);
}

let reserved = false;
export async function reserveSource() {
	if (reserved) return;
	const start = performance.now();
	// SQLite takes an OS file lock on all our platforms. Even a killed process releases it.
	// Never unlink its file: a second waiter could otherwise lock a different inode.
	const db = new DatabaseSync(path.join(workDir, 'source.sqlite'));
	const lock = path.join(workDir, 'build.lock');
	let held = false;
	for (let said = false; ; said = true) {
		if (!held) {
			try {
				db.exec('BEGIN IMMEDIATE');
				held = true;
			} catch (error) {
				if (error.errcode !== 5) throw error; // SQLITE_BUSY
			}
		}
		if (held && claim(lock)) break;
		if (!said) console.log('The VS Code source is reserved. Waiting for it.');
		await setTimeout(250);
	}
	console.log(`VS Code source lock wait: ${Math.round(performance.now() - start)} ms`);
	process.once('exit', () => {
		if (fs.readFileSync(lock, 'utf8') !== String(process.pid)) throw new Error('Lost ownership of ' + lock);
		fs.rmSync(lock);
		db.close();
	});
	if (fs.existsSync(pending)) {
		console.log('Restoring VS Code after an interrupted patch');
		await verifyArchive();
		for (const file of read(pending)) fs.rmSync(path.join(vscodeDir, file), { force: true });
		fs.rmSync(stamp, { force: true });
		await run('tar', ['-xzf', path.basename(archive)], { cwd: workDir });
		fs.rmSync(pending);
	}
	reserved = true;
}

// patchSource removes the old stamp before applying changes. If it stops in between,
// a fresh unpack restores the originals, but cannot remove new files from either job.
export async function applyChanges() {
	const before = fs.existsSync(stamp) ? read(stamp) : undefined;
	if (before?.hash === hashOfChanges()) return;
	const added = new Set(before?.added);
	const overlay = path.join(root, 'overlay');
	for (const entry of fs.readdirSync(overlay, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) added.add(path.relative(overlay, path.join(entry.parentPath, entry.name)));
	}
	const patches = path.join(root, 'patches');
	for (const name of fs.readdirSync(patches).filter(f => f.endsWith('.patch'))) {
		const patch = fs.readFileSync(path.join(patches, name), 'utf8');
		for (const [, file] of patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)) added.add(file);
	}
	fs.writeFileSync(pending + '.new', JSON.stringify([...added]));
	fs.renameSync(pending + '.new', pending);
	await patchSource();
	fs.rmSync(pending);
}
