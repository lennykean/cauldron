// Builders hold the source reservation. Readers never take it, and a writer
// can publish even while a reader is linking files from the previous build.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildsDir, desktopExtensionsDir, root, workDir } from './paths.mjs';

export const packScript = path.join(root, '../extension/extension-packs/build.ts');

export function packsReady(folder = desktopExtensionsDir) {
	const stamp = path.join(folder, 'built-by.ts');
	return fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === fs.readFileSync(packScript, 'utf8');
}

const readers = path.join(workDir, 'build-readers');
const count = path.join(readers, 'count');
const retired = path.join(workDir, 'retired-builds');
const replacing = path.join(workDir, 'replacing.json');
const eviction = dir => path.join(workDir, 'evict-' + path.basename(dir));

// A directory keeps its identity when renamed. An old one cannot have its
// number reused until the last reader of that generation has finished.
function identity(dir) {
	const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
	return stat && `${stat.dev}-${stat.ino}`;
}

function replacement() {
	try {
		return JSON.parse(fs.readFileSync(replacing, 'utf8'));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
}

function snapshot(dir) {
	let id = identity(dir);
	if (!id || fs.existsSync(replacing)) {
		const change = replacement();
		const moves = change?.to === path.relative(workDir, dir);
		if (moves && change.evict) return;
		// Between the two renames the complete previous directory is still available.
		if (!id) id = moves ? change.id : identity(dir);
	}
	if (id) return { dir, id, old: path.join(retired, id) };
}

/** Keep a cache key through restore preflight, package installation and assembly. */
export function pinBuild(web) {
	// Pin before the first lookup. A unique link never waits on another reader.
	fs.mkdirSync(readers, { recursive: true });
	fs.closeSync(fs.openSync(count, 'a'));
	const key = path.dirname(path.resolve(web)) === buildsDir ? '.' + path.basename(web) : '';
	const pin = path.join(readers, `${process.pid}-${randomUUID()}${key}`);
	fs.linkSync(count, pin);
	const release = () => fs.unlinkSync(pin);
	try {
		if (key && fs.existsSync(eviction(web))) fs.rmSync(eviction(web), { force: true });
		return release;
	} catch (error) {
		release();
		throw error;
	}
}

export function readPublished(web, link) {
	const release = pinBuild(web);
	try {
		const inputs = [snapshot(web), snapshot(desktopExtensionsDir)];
		if (!inputs[0] && process.env.CAULDRON_EDITOR_FREE_GB && path.dirname(web) === buildsDir && fs.existsSync(backup(web))) {
			throw new Error(`Editor ${path.basename(web)} is awaiting restore from kept files. See the runner setup log for the cause.`);
		}
		if (inputs.some(input => !input)) return false;
		const seen = new Set();
		for (;;) {
			const paths = inputs.map(input => fs.existsSync(input.old) ? input.old : input.dir);
			const key = JSON.stringify(paths);
			if (seen.has(key)) throw new Error('Build directories moved back during assembly: ' + key);
			seen.add(key);
			let result, missing;
			try {
				result = link(...paths);
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
				missing = error;
			}
			if (inputs.every((input, i) => identity(paths[i]) === input.id)) {
				if (missing) throw missing;
				return result;
			}
			console.log('A build moved during assembly. Linking its retained files.');
		}
	} finally {
		release();
	}
}

// A pin without a key comes from an older reader and protects all builds.
// Check the link count too, in case another reader arrived during this scan.
function inUse(dir) {
	if (!fs.existsSync(readers)) return false;
	let other = 0;
	for (const name of fs.readdirSync(readers)) {
		if (!/^[1-9]\d*-/.test(name)) continue;
		try {
			process.kill(Number(name.split('-')[0]), 0);
		} catch (error) {
			if (error.code === 'EPERM') return true;
			if (error.code !== 'ESRCH') throw error;
			fs.rmSync(path.join(readers, name), { force: true });
			continue;
		}
		const dot = name.indexOf('.');
		if (!dir || dot < 0 || name.slice(dot + 1) === path.basename(dir)) return true;
		other++;
	}
	return fs.statSync(count, { throwIfNoEntry: false })?.nlink > other + 1;
}

// Only the source owner collects, after publication. Anyone pinning after
// the check can only see the new directories.
function collect() {
	if (fs.existsSync(retired) && !inUse()) fs.rmSync(retired, { recursive: true });
}

// A runner job can still be an older checkout that keeps only four builds.
// Both publication and the receiver's restore hold the source reservation.
const kept = path.join(workDir, 'kept');
const backup = dir => path.join(kept, path.basename(dir));

function forget(dir) {
	const saved = backup(dir);
	if (!fs.existsSync(saved)) return;
	const old = path.join(kept, '.old');
	fs.rmSync(old, { recursive: true, force: true });
	fs.renameSync(saved, old);
	fs.rmSync(old, { recursive: true });
}

function keep(dir) {
	const next = path.join(kept, '.new');
	fs.rmSync(next, { recursive: true, force: true });
	fs.mkdirSync(next, { recursive: true });
	for (const file of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const source = path.join(file.parentPath, file.name);
		const target = path.join(next, path.relative(dir, source));
		if (file.isDirectory()) fs.mkdirSync(target);
		else fs.linkSync(source, target);
	}
	forget(dir);
	fs.renameSync(next, backup(dir));
}

// A reader arriving after the scan cancels this proposal before its first
// lookup. The rename decides whether the reader or the eviction came first.
function evict(dir) {
	const proposal = eviction(dir);
	const id = identity(dir);
	fs.writeFileSync(proposal, JSON.stringify({ to: path.relative(workDir, dir), id, evict: true }));
	try {
		if (inUse(dir)) return;
		try {
			fs.renameSync(proposal, replacing);
		} catch (error) {
			if (error.code === 'ENOENT' && !fs.existsSync(proposal)) return;
			throw error;
		}
	} finally {
		fs.rmSync(proposal, { force: true });
	}

	const old = path.join(retired, id);
	try {
		fs.mkdirSync(retired, { recursive: true });
		forget(dir);
		fs.renameSync(dir, old);
		fs.rmSync(replacing);
	} finally {
		recoverPublication();
	}
	// A legacy reader cannot cancel an eviction, but can still finish from old.
	if (!inUse(dir)) fs.rmSync(old, { recursive: true });
}

function prune(builds) {
	const free = process.env.CAULDRON_EDITOR_FREE_GB;
	if (free === undefined) {
		// Keep the fresh build and the three others most recently used.
		for (const dir of builds.slice(3)) fs.renameSync(dir, path.join(retired, identity(dir)));
		collect();
		return;
	}
	if (!/^[1-9]\d*$/.test(free)) throw new Error('CAULDRON_EDITOR_FREE_GB must be a positive integer');
	const minimum = BigInt(free) * 1_000_000_000n;
	collect();
	let warned = false;
	for (;;) {
		const { bavail, bsize } = fs.statfsSync(buildsDir, { bigint: true });
		const available = bavail * bsize;
		if (available >= minimum) return;
		if (available < 15_000_000_000n) {
			if (!warned) console.warn('Free space below 15 GB. Protecting only the fresh build and builds in use.');
			warned = true;
		} else if (builds.length <= 3) {
			// The fresh build is separate. A pinned older key stays in addition to these three.
			console.warn('Less than ' + free + ' GB of free space. Keeping the newest four builds where available and any in use. Free space elsewhere.');
			return;
		}
		if (!builds.length) {
			console.warn('Cannot reach 15 GB free without removing the fresh build or a build in use. Free space elsewhere.');
			return;
		}
		evict(builds.pop());
	}
}

// Called after a failed rename or by the next source owner after a killed one.
export function recoverPublication() {
	const change = replacement();
	if (!change) return;
	const to = path.join(workDir, change.to);
	if (!fs.existsSync(to)) {
		fs.renameSync(path.join(retired, change.id), to);
		console.log('Restored the previous build at ' + to);
	}
	fs.rmSync(replacing);
}

export function publish(from, to, otherBuilds) {
	fs.mkdirSync(retired, { recursive: true });
	const id = identity(to);
	if (id) {
		fs.writeFileSync(replacing + '.new', JSON.stringify({ to: path.relative(workDir, to), id }));
		fs.renameSync(replacing + '.new', replacing);
	}
	try {
		if (id) fs.renameSync(to, path.join(retired, id));
		fs.renameSync(from, to);
	} finally {
		recoverPublication();
	}
	if (otherBuilds && process.env.CAULDRON_EDITOR_FREE_GB) keep(to);
	if (otherBuilds) prune(otherBuilds());
	else collect();
}
