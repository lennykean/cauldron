// The folders for the data and the logs of extensions that the host could not make in the container. The words are ours:
// every extension can make this call, so it only says which folders, and why.

import { toAction } from '../../../base/common/actions.js';
import { localize } from '../../../nls.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import { INotificationHandle, INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import type { MissingFolder } from '../../../workbench/api/common/extHost.protocol.js';

/** A path that the host uses, and nothing with which VS Code would make a link or a command. */
const OURS = /^\/[^[\]()<>\n]{0,200}\/\.cauldron\/data(\/[\w-][\w.-]*){1,5}$/;
export const areFolders = (folders: unknown): folders is MissingFolder[] => Array.isArray(folders) && folders.length > 0 && folders.length <= 3
	&& folders.every(({ path, code }) => typeof path === 'string' && OURS.test(path) && typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code));

/** Why, and what helps. */
function explain(code: string): string {
	switch (code) {
		case 'EEXIST':
		case 'ENOTDIR': return localize('fileInPlace', "A file is in the way. Rename it.");
		case 'EACCES':
		case 'EPERM': return localize('notAllowed', "The user of the container may not write there. Change the owner.");
		case 'EROFS': return localize('readOnly', "That place is read-only.");
		case 'ENOSPC': return localize('diskFull', "The disk is full. Make room.");
	}
	return localize('otherReason', "The system says {0}.", code);
}

let shown: INotificationHandle | undefined;
/** One message for all, and a later one takes its place, however often a host says it. */
export function tellOfFolders(commands: ICommandService, notifications: INotificationService, folders: readonly MissingFolder[]): void {
	const reasons = [...new Set(folders.map(({ code }) => code))].map(code => {
		const paths = folders.filter(one => one.code === code).map(({ path }) => path).join(', ');
		return localize('missingFolder', "{0}: {1}", paths, explain(code));
	});
	shown?.close();
	shown = notifications.notify({
		severity: Severity.Error,
		message: localize('missingFolders', "Extensions cannot save their data or logs. {0}", reasons.join(' ')),
		actions: { primary: [toAction({ id: 'restart', label: localize('restartExtensions', "Restart Extensions"), run: () => commands.executeCommand('workbench.action.restartExtensionHost') })] },
	});
}
