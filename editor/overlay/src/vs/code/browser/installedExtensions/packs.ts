// The archives of installed extensions. The store has one file with everything in it, for the platform that somebody has
// chosen. The browser keeps it as it came, and the worker of the extensions reads what it needs:
// extension/extension-packs has the reader. What VS Code itself shows of an extension, such as its icon, still comes from
// the address of the extension.

import type { URI } from '../../../base/common/uri.js';
import { TargetPlatform } from '../../../platform/extensions/common/extensions.js';
import { readAll } from './downloads.js';
import { fileAt } from './fileAddress.js';
import { isSigned } from './signatures.js';
import { BUILT_IN_FOLDER } from './wall.js';

const CACHE = 'extension-packs';
/** The address of an installed extension: publisher, name, version, and the platform if there is one. */
const LOCATION = /^\/vscode\/unpkg\/([\w-]+)\/([\w.-]+)\/([\w.-]+)(?:\+([\w-]+))?\/extension\/?$/;
const STORE = 'open-vsx.org';

type Location = Pick<URI, 'scheme' | 'authority' | 'path'>;

/** One version of an extension. `platform` is not there if one archive is for all. */
export interface Version { publisher: string; name: string; version: string; platform?: string }

function versionAt({ scheme, authority, path }: Location): Version | undefined {
	const [, publisher, name, version, platform] = (scheme === 'https' && authority === STORE && LOCATION.exec(path)) || [];
	return publisher ? { publisher, name, version, platform } : undefined;
}

/** For which platform the build at this address is. VS Code in a browser says `web` of each one. Undefined if it is not from the store. */
export function platformAt(location: Location): TargetPlatform | undefined {
	const version = versionAt(location);
	return version && (version.platform as TargetPlatform | undefined ?? TargetPlatform.UNIVERSAL);
}

const archiveOf = ({ publisher, name, version, platform }: Version): string =>
	`https://${STORE}/vscode/gallery/publishers/${publisher}/vsextensions/${name}/${version}/vspackage${platform ? `?targetPlatform=${platform}` : ''}`;
const signatureOf = ({ publisher, name, version, platform }: Version): string =>
	`https://${STORE}/api/${publisher}/${name}/${platform ? `${platform}/` : ''}${version}/file/${publisher}.${name}-${version}${platform ? `@${platform}` : ''}.sigzip`;

/** The one archive with all that VS Code brings along on a desktop: see builtIns.ts. */
const isBuiltIn = ({ scheme, authority, path }: Location): boolean => `${scheme}://${authority}` === globalThis.location.origin && new RegExp(`${BUILT_IN_FOLDER}[0-9a-f]+$`).test(path);

class NotThere extends Error { }

async function download(address: string): Promise<Response> {
	const response = await fetch(address).catch(() => { throw new Error(`${STORE} does not answer. Is this computer online?`); });
	if (response.status === 404) {
		throw new NotThere(`${STORE} did not send the files. It answered with 404.`);
	}
	if (!response.ok) {
		throw new Error(`${STORE} did not send the files. It answered with ${response.status}.`);
	}
	return response;
}

/** The archive is not the one that the store has signed. */
export class NotSigned extends Error { }

/** Downloads the archive if it is not here yet. The browser may have thrown it away to make room. */
export async function getPack(wanted: Version, { unsigned = false } = {}): Promise<Blob> {
	const address = archiveOf(wanted);
	const cache = await caches.open(CACHE);
	const kept = await cache.match(address);
	if (kept) {
		return kept.blob();
	}
	const pack = await readAll(await download(address), `${wanted.publisher}.${wanted.name}`);
	if (!unsigned && !await isSigned(pack, await (await download(signatureOf(wanted))).blob())) {
		throw new NotSigned(`These files are not the ones that ${STORE} has signed.`);
	}
	// Without a copy, each window would download it again.
	await cache.put(address, new Response(pack));
	return pack;
}

// Nobody can send a file of a person again. So it is not with those that come back by themselves, and nothing removes it
// but the removal of its extension, or another file in its place.
const FILES = 'extension-files';
/** The browser only keeps answers for addresses of the web, and the pages of the Chrome extension have none. Nothing asks this one. */
function placeOf(hash: string): string {
	const { protocol, origin } = globalThis.location;
	return `${protocol.startsWith('http') ? origin : 'https://cauldron.invalid'}/${FILES}/${hash}`;
}

export const keepFile = async (hash: string, file: Blob): Promise<void> => (await caches.open(FILES)).put(placeOf(hash), new Response(file));

export async function forgetFile(hash: string): Promise<void> {
	if (await caches.has(FILES)) {
		await (await caches.open(FILES)).delete(placeOf(hash));
	}
}

export async function getFile(hash: string): Promise<Blob> {
	const file = await caches.has(FILES) && await (await caches.open(FILES)).match(placeOf(hash));
	if (!file) {
		throw new Error('The file that this extension was installed from is not in this browser any more. Install it from the file again.');
	}
	return file.blob();
}

/** One extension is for all projects, but their containers can be different: `isMusl` is one like Alpine. */
async function packOf(location: Location, isMusl: boolean): Promise<Blob> {
	if (isBuiltIn(location)) {
		const response = await fetch(`${location.path}.zip`);
		if (!response.ok) {
			throw new Error(`VS Code's own extensions did not come: ${response.status}`);
		}
		return response.blob();
	}
	const file = fileAt(location);
	if (file) {
		return getFile(file.hash);
	}
	const version = versionAt(location);
	if (!version) {
		throw new Error(`There is no archive for ${location.path}`);
	}
	if (isMusl && version.platform) {
		// Some programs run there without a build of their own.
		return getPack({ ...version, platform: TargetPlatform.ALPINE_ARM64 }).catch(error => {
			if (error instanceof NotThere) {
				return getPack(version);
			}
			throw error;
		});
	}
	return getPack(version);
}

export async function forgetPack(location: Location): Promise<void> {
	const file = fileAt(location);
	if (file) {
		await forgetFile(file.hash);
	}
	const version = versionAt(location);
	// Asking for the cache would make it, for people who have no such extensions.
	if (version && await caches.has(CACHE)) {
		const cache = await caches.open(CACHE);
		await Promise.all([version, { ...version, platform: TargetPlatform.ALPINE_ARM64 }].map(one => cache.delete(archiveOf(one))));
	}
}

/**
 * Answers a worker that asks for an archive with `{ id, location }`: with `{ id, pack }` or `{ id, problem }`. It only
 * downloads from the store, and this page's own. Everybody can have these archives, so it does not matter who asks. The
 * file of a person can be private, and whoever knows its address knows the hash of all that is in it.
 */
export function servePacks(): MessagePort {
	const { port1, port2 } = new MessageChannel();
	port1.onmessage = async ({ data }) => {
		const { id, location } = (data ?? {}) as { id?: unknown; location?: Partial<Location> & { isMusl?: unknown } };
		const { scheme, authority, path } = location ?? {};
		try {
			if (typeof scheme !== 'string' || typeof authority !== 'string' || typeof path !== 'string') {
				throw new Error('An address is missing');
			}
			port1.postMessage({ id, pack: await packOf({ scheme, authority, path }, location?.isMusl === true) });
		} catch (error) {
			port1.postMessage({ id, problem: String(error) });
		}
	};
	return port2;
}
