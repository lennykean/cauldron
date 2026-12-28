// The extension host for the desktop is a program in the container of its window. Like any other, it can end before its
// time: it uses too much memory, or somebody stops all programs of its kind. VS Code on a computer starts it again then,
// and in a browser it only writes into its log. This does what VS Code does on a computer.

import { localize } from '../../../nls.js';
import { ILogService } from '../../../platform/log/common/log.js';
import type { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import { ExtensionHostCrashTracker } from '../../../workbench/services/extensions/common/abstractExtensionService.js';
import { LocalWebWorkerRunningLocation } from '../../../workbench/services/extensions/common/extensionRunningLocation.js';
import type { IExtensionHostManager } from '../../../workbench/services/extensions/common/extensionHostManagers.js';
import { INSTALLED } from './wall.js';

let stillRuns = async (): Promise<boolean> => true;
/** `find` says whether the container that the extensions ran in is still there. Without it, whoever follows it starts them. */
export const setContainerStillRuns = (find: () => Promise<boolean>): void => void (stillRuns = find);

const crashes = new ExtensionHostCrashTracker();

/** `start` ends all hosts and starts them again, as after "Restart Extension Host". */
export async function startAgainAfterCrash(host: IExtensionHostManager, services: IInstantiationService, start: () => Promise<void>): Promise<void> {
	if (!host.representsRunningLocation(new LocalWebWorkerRunningLocation(INSTALLED))) {
		return;
	}
	if (!await stillRuns().catch(() => false)) {
		return;
	}
	const [log, notifications] = services.invokeFunction(accessor => [accessor.get(ILogService), accessor.get(INotificationService)] as const);
	crashes.registerCrash();
	if (crashes.shouldAutomaticallyRestart()) {
		log.info('Automatically restarting the extension host.');
		notifications.status(localize('extensions start again', "The extension host terminated unexpectedly. Restarting..."), { hideAfter: 5000 });
		await start();
		return;
	}
	notifications.prompt(Severity.Error, localize('extensions ended often', "Extensions are off: they ended unexpectedly 3 times within 5 minutes."),
		[{ label: localize('start extensions again', "Restart Extensions"), run: () => void start() }]);
}
