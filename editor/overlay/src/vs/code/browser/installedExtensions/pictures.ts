// An installed extension names its icons by their place on its computer, which is the container. A page cannot load
// those, and the store has the same files.

import { IDisposable } from '../../../base/common/lifecycle.js';
import { FileAccess, Schemas } from '../../../base/common/network.js';
import { joinPath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { fileAt } from './fileAddress.js';
import { isInstalled } from './wall.js';

/** See workbench/api/node/containerAddresses.ts for the name of the folder. */
const FOLDER = /\/\.cauldron\/extensions\/([^/]+)\/(.+)$/;

let current: IDisposable | undefined;

export function showPicturesOf(extensions: () => readonly IExtensionDescription[]): void {
	const inStore = (file: URI): URI | undefined => {
		const [, folder, rest] = FOLDER.exec(file.path) ?? [];
		const extension = folder && extensions().find(one => isInstalled(one) && (fileAt(one.extensionLocation)?.name ?? `${one.identifier.value}-${one.version}`).toLowerCase() === folder.toLowerCase());
		return extension ? FileAccess.uriToBrowserUri(joinPath(extension.extensionLocation, rest)) : undefined;
	};
	current?.dispose();
	current = FileAccess.registerBrowserUriProvider(Schemas.file, {
		uriToBrowserUri: file => inStore(file) ?? file,
		// For Markdown.
		resolve: async file => ({ object: inStore(file) ?? file, dispose() { } }),
	});
}
