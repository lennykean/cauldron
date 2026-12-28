// Default test profiles live in the job/process temporary directory (os.tmpdir() / TMPDIR),
// never in the shared .cache/editor folder, and are cleaned up on normal close and safe error paths.
// Caller-provided profiles, parallel unrelated profiles, and in-use profiles are never deleted.
// This test never deletes from or assumes stability of the shared workDir.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { workDir } from '../scripts/paths.mjs';
import { openEditor, openPage } from './harness.mjs';

const isInside = (parent, child) => {
	if (!fs.existsSync(parent) || !fs.existsSync(child)) return false;
	const rel = path.relative(fs.realpathSync(parent), fs.realpathSync(child));
	return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const isPathUnder = (parent, child) => {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const isBrowserLive = browser => {
	const proc = browser?.process?.();
	if (proc) return proc.exitCode === null && proc.signalCode === null;
	return Boolean(browser?.connected);
};

/**
 * One common lifecycle for every opened browser session and pending test gate:
 * - Tracks each session immediately as it opens (even if a sibling launch rejects).
 * - Always releases pending gates in finally before closing tracked sessions so early failures never hang.
 * - Restores original browser/server close hooks, closes every tracked session, surfaces any teardown
 *   errors alongside the test error, and records any still-live session profile in `liveProfiles`.
 */
export async function withTrackedSessions(liveProfiles, body) {
	const sessions = [];
	const gates = [];
	const register = session => {
		sessions.push({
			session,
			realClose: session.browser?.close?.bind(session.browser),
			realServerClose: session.server?.close?.bind(session.server),
		});
		return session;
	};
	const open = async fn => {
		try {
			return register(await fn());
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const kept = /kept in-use profile (\S+)/.exec(detail);
			liveProfiles.add(
				kept
					? `rejected open kept in-use profile ${kept[1]}`
					: `rejected open has uncertain cleanup (${detail.split('\n')[0]})`,
			);
			throw error;
		}
	};
	const expectLaunchFailure = async (fn, { isPreLaunchError, expectRemoved = true, allowCleanupError } = {}) => {
		let made = [];
		let resolved;
		let caught;
		await captureMkdtemp(async created => {
			try {
				resolved = await fn();
			} catch (error) {
				caught = error;
			} finally {
				made = created;
			}
		});
		if (resolved) {
			register(resolved);
			throw new assert.AssertionError({ message: 'expected launch failure, but open succeeded' });
		}
		const detail = caught instanceof Error ? caught.message : String(caught);
		const hasCleanupError = /Cleanup failed:|kept in-use profile/i.test(detail)
			&& !(allowCleanupError && allowCleanupError(caught));
		const remaining = made.filter(dir => fs.existsSync(dir));
		const confirmedNoBrowser = isPreLaunchError ? isPreLaunchError(caught) : false;
		if (!confirmedNoBrowser || hasCleanupError || (expectRemoved && remaining.length > 0)) {
			const where = remaining.length > 0 ? remaining.join(', ') : detail.split('\n')[0];
			liveProfiles.add(`launch failure left uncertain or uncleaned state (${where})`);
		}
		return { error: caught, created: made };
	};
	const openAll = async fns => {
		const settled = await Promise.allSettled(fns.map(fn => open(fn)));
		const rejected = settled.find(item => item.status === 'rejected');
		if (rejected) throw rejected.reason;
		return settled.map(item => item.value);
	};
	const addGate = () => {
		const gate = Promise.withResolvers();
		gates.push(gate);
		return gate;
	};

	let result;
	let bodyError;
	try {
		result = await body({ open, openAll, addGate, expectLaunchFailure });
	} catch (error) {
		bodyError = error;
	} finally {
		for (const gate of gates) gate.resolve();

		const cleanupErrors = [];
		for (const { session, realClose, realServerClose } of sessions) {
			if (realClose && session.browser) session.browser.close = realClose;
			if (realServerClose && session.server) session.server.close = realServerClose;
			try {
				await session.close();
			} catch (error) {
				cleanupErrors.push(error);
			}
			if (isBrowserLive(session.browser) && session.profile) {
				liveProfiles.add(session.profile);
				cleanupErrors.push(new Error(`browser remained live after teardown; preserved ${session.profile}`));
			}
		}

		if (cleanupErrors.length > 0) {
			const detail = cleanupErrors.map(e => (e instanceof Error ? e.message : String(e))).join('; ');
			if (bodyError) {
				if (bodyError instanceof Error) {
					bodyError.message = `${bodyError.message}\nTeardown failed: ${detail}`;
				}
			} else {
				bodyError = cleanupErrors.length === 1
					? cleanupErrors[0]
					: new AggregateError(cleanupErrors, detail);
			}
		}
	}
	if (bodyError) throw bodyError;
	return result;
}

/** Removes the private test sandbox only when no known-live or uncertain browser profiles remain inside it. */
export function teardownSandbox(dir, liveProfiles) {
	if (!dir) return false;
	if (liveProfiles.size > 0) {
		console.error(`Preserving sandbox ${dir} (not deleting): ${[...liveProfiles].join('; ')}`);
		return false;
	}
	fs.rmSync(dir, { recursive: true, force: true });
	return true;
}

const withEnv = async (overrides, fn) => {
	const saved = {};
	for (const [key, value] of Object.entries(overrides)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
};

/** Captures the exact paths created by this test's own fs.mkdtempSync calls without reading shared directories. */
const captureMkdtemp = async fn => {
	const created = [];
	const original = fs.mkdtempSync;
	fs.mkdtempSync = function (...args) {
		const made = original.apply(this, args);
		created.push(made);
		return made;
	};
	try {
		await fn(created);
	} finally {
		fs.mkdtempSync = original;
	}
};

/** Creates a parallel disposable sentinel outside harness ownership and returns a check that it stayed untouched. */
function makeParallelSentinel(dir, name = 'tmp-profile-sentinel-372') {
	const folder = path.join(dir, name);
	const marker = path.join(folder, 'sentinel.txt');
	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(marker, 'unrelated-parallel-sentinel-372\n');
	return () => {
		assert.equal(fs.existsSync(folder), true, `parallel sentinel ${folder} must remain`);
		assert.equal(fs.readFileSync(marker, 'utf8'), 'unrelated-parallel-sentinel-372\n');
	};
}

if (import.meta.main) {
	let sandbox;
	const liveProfiles = new Set();

	before(() => {
		// Keep temp prefixes short so nested TMPDIR paths stay under Linux's 108-byte AF_UNIX socket limit.
		sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'h'));
	});

	after(() => {
		teardownSandbox(sandbox, liveProfiles);
	});

	test('existing TMPDIR: default profile lives in TMPDIR (not workDir), cleans up on close, and preserves parallel sentinel', async () => {
		const existingTmp = path.join(sandbox, 'e');
		fs.mkdirSync(existingTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(existingTmp);
		await withEnv({ TMPDIR: existingTmp }, () => withTrackedSessions(liveProfiles, async ({ open }) => {
			const editor = await open(() => openPage({ address: '?stand-ins' }));
			const profilePath = editor.profile;
			assert.ok(fs.existsSync(profilePath), 'profile directory should exist while open');
			assert.ok(isInside(existingTmp, profilePath), `expected ${profilePath} inside ${existingTmp}`);
			assert.ok(!isInside(workDir, profilePath), `profile ${profilePath} must not be in ${workDir}`);
			assert.ok((await editor.text('.part.sidebar')).length > 0, 'page should render normally');
			await editor.close();
			assert.equal(fs.existsSync(profilePath), false, 'default profile should be removed on close');
			assert.equal(fs.existsSync(existingTmp), true, 'parent TMPDIR must remain');
			checkSentinel();
		}));
	});

	test('fresh non-existent TMPDIR: created automatically and default profile cleans up on close', async () => {
		const freshTmp = path.join(sandbox, 'f');
		assert.equal(fs.existsSync(freshTmp), false);
		await withEnv({ TMPDIR: freshTmp }, () => withTrackedSessions(liveProfiles, async ({ open }) => {
			const editor = await open(() => openPage({ address: '?stand-ins' }));
			const profilePath = editor.profile;
			assert.ok(fs.existsSync(profilePath), 'profile directory should exist while open');
			assert.ok(isInside(freshTmp, profilePath), `expected ${profilePath} inside ${freshTmp}`);
			assert.ok(!isInside(workDir, profilePath), `profile ${profilePath} must not be in ${workDir}`);
			await editor.close();
			assert.equal(fs.existsSync(profilePath), false, 'default profile should be removed on close');
			assert.equal(fs.existsSync(freshTmp), true, 'parent TMPDIR must remain');
		}));
	});

	test('launch error preserves original error, cleans up exact created profile, and preserves parallel sentinel', async () => {
		const errTmp = path.join(sandbox, 'l');
		fs.mkdirSync(errTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(errTmp);
		const missingBrowser = path.join(sandbox, 'missing-chrome-for-372');
		const isMissingLaunch = error => {
			const text = `${error?.message ?? ''}\n${error?.stack ?? ''}`;
			return text.includes('missing-chrome-for-372') || /ENOENT|Failed to launch/i.test(text);
		};
		await withEnv({ TMPDIR: errTmp, CAULDRON_CHROME: missingBrowser }, () => withTrackedSessions(liveProfiles, async ({ expectLaunchFailure }) => {
			const { error, created } = await expectLaunchFailure(
				() => openPage({ address: '?stand-ins' }),
				{ isPreLaunchError: isMissingLaunch, expectRemoved: true },
			);
			assert.ok(isMissingLaunch(error), 'must preserve the original launch error');
			assert.equal(created.length, 1, `expected harness to create exactly 1 profile, got ${JSON.stringify(created)}`);
			const [made] = created;
			assert.ok(isPathUnder(errTmp, made), `expected created profile ${made} under ${errTmp}`);
			assert.ok(!isPathUnder(workDir, made), `created profile ${made} must not be under ${workDir}`);
			assert.equal(fs.existsSync(made), false, `launch error leaked its own created profile ${made}`);
			checkSentinel();
		}));
	});

	test('launch error reports cleanup failure alongside original error without masking it', async () => {
		const errTmp = path.join(sandbox, 'k');
		fs.mkdirSync(errTmp, { recursive: true });
		const missingBrowser = path.join(sandbox, 'missing-chrome-cleanup-372');
		const origRm = fs.rmSync;
		const isMissingLaunch = error => {
			const text = `${error?.message ?? ''}`;
			return text.includes('missing-chrome-cleanup-372') || /ENOENT|Failed to launch/i.test(text);
		};
		const isInjectedRm = error => /Cleanup failed: simulated rmSync failure 372/.test(`${error?.message ?? ''}`)
			&& !/kept in-use profile/i.test(`${error?.message ?? ''}`);
		await withEnv({ TMPDIR: errTmp, CAULDRON_CHROME: missingBrowser }, () => withTrackedSessions(liveProfiles, async ({ expectLaunchFailure }) => {
			let leaked;
			let error;
			try {
				const result = await expectLaunchFailure(
					() => {
						fs.rmSync = function (target, ...rest) {
							if (typeof target === 'string' && isPathUnder(errTmp, target)) {
								throw new Error('simulated rmSync failure 372');
							}
							return origRm.call(this, target, ...rest);
						};
						return openPage({ address: '?stand-ins' });
					},
					{ isPreLaunchError: isMissingLaunch, expectRemoved: false, allowCleanupError: isInjectedRm },
				);
				error = result.error;
				leaked = result.created[0];
			} finally {
				fs.rmSync = origRm;
			}
			assert.ok(isMissingLaunch(error) && isInjectedRm(error), `must report both original launch error and cleanup failure, got: ${error?.message}`);
			if (leaked && isPathUnder(sandbox, leaked)) {
				fs.rmSync(leaked, { recursive: true, force: true });
			}
		}));
	});

	test('close error after browser exited preserves original error and removes default profile', async () => {
		const closeTmp = path.join(sandbox, 'c');
		fs.mkdirSync(closeTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(closeTmp);
		await withEnv({ TMPDIR: closeTmp }, () => withTrackedSessions(liveProfiles, async ({ open }) => {
			const editor = await open(() => openPage({ address: '?stand-ins' }));
			const profilePath = editor.profile;
			const realClose = editor.browser.close.bind(editor.browser);
			editor.browser.close = async () => {
				await realClose();
				throw new Error('simulated close failure after exit 372');
			};
			await assert.rejects(() => editor.close(), /simulated close failure after exit 372/);
			assert.equal(fs.existsSync(profilePath), false, 'default profile must be removed once browser has exited');
			checkSentinel();
		}));
	});

	test('close error while browser is still running preserves original error, keeps in-use profile, and retries on second close', async () => {
		const liveTmp = path.join(sandbox, 'r');
		fs.mkdirSync(liveTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(liveTmp);
		await withEnv({ TMPDIR: liveTmp }, () => withTrackedSessions(liveProfiles, async ({ open }) => {
			const editor = await open(() => openPage({ address: '?stand-ins' }));
			const profilePath = editor.profile;
			const realClose = editor.browser.close.bind(editor.browser);
			let attempts = 0;
			editor.browser.close = async () => {
				attempts++;
				if (attempts === 1) throw new Error('simulated close failure while running 372');
				return realClose();
			};
			await assert.rejects(
				() => editor.close(),
				error => /simulated close failure while running 372/.test(error.message) && /kept in-use profile/.test(error.message),
				'must preserve close error and report kept in-use profile',
			);
			assert.equal(fs.existsSync(profilePath), true, 'in-use profile must not be deleted while browser is still running');
			assert.equal(attempts, 1);

			await editor.close();
			assert.equal(attempts, 2, 'second close must retry browser.close after failure');
			assert.equal(fs.existsSync(profilePath), false, 'default profile should be removed once retry closes browser');
			checkSentinel();
		}));
	});

	test('concurrent close shares pending browser and server close across openPage and openEditor', async () => {
		const concTmp = path.join(sandbox, 'q');
		fs.mkdirSync(concTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(concTmp);
		await withEnv({ TMPDIR: concTmp }, () => withTrackedSessions(liveProfiles, async ({ open, addGate }) => {
			for (const [label, launchOne] of [
				['openPage', () => openPage({ address: '?stand-ins' })],
				['openEditor', () => openEditor({ asWebPage: true })],
			]) {
				const editor = await open(launchOne);
				const profilePath = editor.profile;
				const realClose = editor.browser.close.bind(editor.browser);
				const gate = addGate();
				let browserCalls = 0;
				editor.browser.close = async () => {
					browserCalls++;
					await gate.promise;
					return realClose();
				};
				let secondSettled = false;
				const firstPromise = editor.close();
				await new Promise(r => setImmediate(r));
				const secondPromise = editor.close().then(() => { secondSettled = true; });
				await new Promise(r => setImmediate(r));
				assert.equal(secondSettled, false, `${label}: second close must stay pending while first browser close is running`);
				assert.equal(browserCalls, 1, `${label}: browser.close should only be invoked once concurrently`);
				assert.equal(fs.existsSync(profilePath), true, `${label}: profile must stay while close is pending`);
				gate.resolve();
				await Promise.all([firstPromise, secondPromise]);
				assert.equal(secondSettled, true);
				assert.equal(browserCalls, 1);
				assert.equal(fs.existsSync(profilePath), false, `${label}: profile should be removed once shared close settles`);
			}
			checkSentinel();
		}));
	});

	test('server close pending and retry after failure do not falsely succeed', async () => {
		const srvTmp = path.join(sandbox, 's');
		fs.mkdirSync(srvTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(srvTmp);
		await withEnv({ TMPDIR: srvTmp }, () => withTrackedSessions(liveProfiles, async ({ open }) => {
			const editor = await open(() => openPage({ address: '?stand-ins' }));
			const profilePath = editor.profile;
			const realServerClose = editor.server.close.bind(editor.server);
			let serverCalls = 0;
			editor.server.close = async () => {
				serverCalls++;
				if (serverCalls === 1) throw new Error('simulated server close failure 372');
				return realServerClose();
			};
			await assert.rejects(() => editor.close(), /simulated server close failure 372/);
			assert.equal(serverCalls, 1);
			assert.equal(fs.existsSync(profilePath), false, 'default profile removed once browser exited');
			await editor.close();
			assert.equal(serverCalls, 2, 'second close must retry server.close after failure');
			checkSentinel();
		}));
	});

	test('explicit caller profile with marker is preserved on normal close, close error, and launch error', async () => {
		const explicitDir = path.join(sandbox, 'x');
		const marker = path.join(explicitDir, 'marker.txt');
		fs.mkdirSync(explicitDir, { recursive: true });
		fs.writeFileSync(marker, 'keep-caller-marker-372\n');

		await withTrackedSessions(liveProfiles, async ({ open }) => {
			// 1. Ordinary open and close
			const editor = await open(() => openPage({ address: '?stand-ins', profile: explicitDir }));
			assert.equal(editor.profile, explicitDir);
			await editor.close();
			assert.equal(fs.readFileSync(marker, 'utf8'), 'keep-caller-marker-372\n');

			// 2. Close failure must still preserve caller profile
			const editor2 = await open(() => openPage({ address: '?stand-ins', profile: explicitDir }));
			const realClose = editor2.browser.close.bind(editor2.browser);
			editor2.browser.close = async () => {
				await realClose();
				throw new Error('simulated explicit close failure 372');
			};
			await assert.rejects(() => editor2.close(), /simulated explicit close failure 372/);
			assert.equal(fs.readFileSync(marker, 'utf8'), 'keep-caller-marker-372\n');
		});

		// 3. Launch failure must still preserve caller profile
		const missingBrowser = path.join(sandbox, 'missing-chrome-explicit-372');
		const isMissingExplicit = error => `${error?.message ?? ''}`.includes('missing-chrome-explicit-372') || /ENOENT|Failed to launch/i.test(`${error?.message ?? ''}`);
		await withEnv({ CAULDRON_CHROME: missingBrowser }, () => withTrackedSessions(liveProfiles, async ({ expectLaunchFailure }) => {
			const { error } = await expectLaunchFailure(
				() => openPage({ address: '?stand-ins', profile: explicitDir }),
				{ isPreLaunchError: isMissingExplicit, expectRemoved: false },
			);
			assert.ok(isMissingExplicit(error));
		}));
		assert.equal(fs.readFileSync(marker, 'utf8'), 'keep-caller-marker-372\n');
	});

	test('two independent sessions use distinct profiles in TMPDIR and close independently', async () => {
		const pairTmp = path.join(sandbox, 't');
		fs.mkdirSync(pairTmp, { recursive: true });
		const checkSentinel = makeParallelSentinel(pairTmp);
		await withEnv({ TMPDIR: pairTmp }, () => withTrackedSessions(liveProfiles, async ({ openAll }) => {
			const [first, second] = await openAll([
				() => openPage({ address: '?stand-ins' }),
				() => openPage({ address: '?stand-ins' }),
			]);
			const firstProfile = first.profile;
			const secondProfile = second.profile;
			assert.notEqual(firstProfile, secondProfile, 'two sessions must use distinct profiles');
			assert.ok(isInside(pairTmp, firstProfile), `expected ${firstProfile} inside ${pairTmp}`);
			assert.ok(isInside(pairTmp, secondProfile), `expected ${secondProfile} inside ${pairTmp}`);
			assert.ok(!isInside(workDir, firstProfile));
			assert.ok(!isInside(workDir, secondProfile));

			await first.close();
			assert.equal(fs.existsSync(firstProfile), false, 'first profile should be removed when first closes');
			assert.equal(fs.existsSync(secondProfile), true, 'second profile must stay intact while second is open');
			assert.ok((await second.text('.part.sidebar')).length > 0, 'second session must remain usable after first closes');

			await second.close();
			assert.equal(fs.existsSync(secondProfile), false, 'second profile should be removed when second closes');
			checkSentinel();
		}));
	});
}
