// The files inside the files that extensions were installed from: what the page itself needs of them, such as the
// package.json, a README and pictures. The extension's own code gets the whole archive: see packs.ts.

import { FileAccess } from '../../../base/common/network.js';
import { joinPath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { createFileSystemProviderError, FileSystemProviderErrorCode } from '../../../platform/files/common/files.js';
import { FetchFileSystemProvider } from '../../../workbench/services/extensions/browser/webWorkerFileSystemProvider.js';
import { FILE_SCHEME, fileAt } from './fileAddress.js';
import { openInPage, PackInPage } from './pack.js';
import { getFile } from './packs.js';

const opened = new Map<string, Promise<PackInPage>>();
function open(hash: string): Promise<PackInPage> {
	const pack = opened.get(hash) ?? getFile(hash).then(openInPage);
	opened.set(hash, pack);
	pack.catch(() => opened.delete(hash));
	return pack;
}

export class FilesOfFiles extends FetchFileSystemProvider {

	override async readFile(resource: URI): Promise<Uint8Array> {
		const { hash, file } = fileAt(resource) ?? {};
		const data = hash && await (await open(hash)).read(file!.slice(1));
		if (!data) {
			throw createFileSystemProviderError(resource.path, FileSystemProviderErrorCode.FileNotFound);
		}
		return data;
	}
}

/** The browser loads these itself, so they need an address that it knows. */
const PICTURES: Readonly<Record<string, string>> = { svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf' };
const MOST_BYTES = 10 * 2 ** 20;
const addresses = new Map<string, URI>();
FileAccess.registerBrowserUriProvider(FILE_SCHEME, {
	uriToBrowserUri: uri => addresses.get(uri.path) ?? uri,
	resolve: async uri => ({ object: addresses.get(uri.path) ?? uri, dispose() { } }),
});

const shown = new Set<string>();
/** Before VS Code shows anything of the extension, because it asks for these addresses without waiting. */
export async function preparePictures(location: URI): Promise<void> {
	const { hash } = fileAt(location) ?? {};
	if (!hash || shown.has(hash)) {
		return;
	}
	shown.add(hash);
	try {
		const pack = await open(hash);
		let left = MOST_BYTES;
		for (const [path, { size }] of pack.files) {
			const type = PICTURES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
			if (type && size <= left) {
				left -= size;
				const data = await pack.read(path) as Uint8Array<ArrayBuffer>;
				addresses.set(joinPath(location, path).path, URI.parse(URL.createObjectURL(new Blob([data], { type }))));
			}
		}
	} catch {
		// Whoever starts the extension says it: without pictures, it still runs.
	}
}

/** Where its page in the Extensions view finds these. The store tells it of its own ones. */
export async function textsOf(location: URI): Promise<{ readme?: URI; changelog?: URI }> {
	const { hash } = fileAt(location) ?? {};
	const pack = hash ? await open(hash).catch(() => undefined) : undefined;
	const find = (name: RegExp) => {
		const path = [...pack?.list('') ?? []].find(file => name.test(file));
		return path ? joinPath(location, path) : undefined;
	};
	return { readme: find(/^readme(\.md|\.txt)?$/i), changelog: find(/^changelog(\.md|\.txt)?$/i) };
}
