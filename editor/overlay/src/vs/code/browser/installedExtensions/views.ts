// The address of a view says in whose window it is. A page in a frame of the view gets its files from the machine, and the
// browser tells the machine who shows it. A view of an installed extension reaches what the container of its window does.
// machine/src/preview-address.ts reads this address again, and docs/networking.md has the rule.

import type { WebviewExtensionDescription } from '../../../workbench/contrib/webview/browser/webview.js';
import { isInstalled } from './wall.js';

let ownerOf = async (): Promise<string | undefined> => undefined;
/** `find` returns 12 digits that stand for the project of this window. */
export const setOwnerOfViews = (find: () => Promise<string | undefined>): void => void (ownerOf = find);

/** These are no hexadecimal digits, so they stand for nobody. */
const UNKNOWN = 'v'.repeat(12);

/**
 * `hash` is VS Code's own name for the view, and has 52 characters. The views of Cauldron keep it. All others get one
 * with 51, and its end stands for the project. Nobody but Cauldron can show a page at such an address.
 */
export async function nameOfView(hash: string, extension: WebviewExtensionDescription | undefined): Promise<string> {
	if (extension?.location && !isInstalled({ extensionLocation: extension.location })) {
		return hash;
	}
	const owner = await ownerOf().catch(() => undefined);
	return hash.slice(0, 39) + (/^[0-9a-f]{12}$/.exec(owner ?? '')?.[0] ?? UNKNOWN);
}
