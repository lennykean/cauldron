// Extensions keep their data and their logs in folders of the container. When VS Code cannot make one, it only writes that
// to its log, and an extension fails later with an error that nobody can place. So the window hears of it: see folders.ts
// next to the wall around installed extensions, which has the words.

import { MainContext, type MissingFolder } from './extHost.protocol.js';
import { IExtHostRpcService } from './extHostRpcService.js';

/** The host makes the folders before it can speak to the window. */
const missing: MissingFolder[] = [];
export const folderIsMissing = (path: string, { code }: Error & { code?: string }): void => void missing.push({ path, code: code ?? 'EIO' });

/**
 * Before the first extension starts, because VS Code shows three messages at a time, and those that need the folder can
 * bring many. They start all the same: many need no folder.
 */
export function tellOfMissingFolders(rpc: IExtHostRpcService): void {
	if (missing.length) {
		rpc.getProxy(MainContext.MainThreadExtensionService).$missesFolders(missing);
	}
}
