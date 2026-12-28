import { basename, dirname, joinPath } from '../../../base/common/resources.js';
import type { URI } from '../../../base/common/uri.js';
import { TargetPlatform, type IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { fileAt } from './fileAddress.js';

/** Their programs run in a container. */
export const INSTALLED_PLATFORM = TargetPlatform.LINUX_ARM64;

/**
 * Where an extension is now that was at `old` when it made a view. For its host, it is a folder in the container, and the
 * page only knows its address in the store. Without this, VS Code takes the one for a new place of the other, and refuses
 * the files of a view that comes back. Those that VS Code brings along have the same folder as before.
 */
export function placeNow(old: URI, { identifier, version, extensionLocation }: IExtensionDescription): URI {
	if (old.scheme !== 'file') {
		return extensionLocation;
	}
	const id = identifier.value.toLowerCase();
	return basename(old).startsWith(`${id}-`) ? joinPath(dirname(old), fileAt(extensionLocation)?.name ?? `${id}-${version}`) : old;
}
