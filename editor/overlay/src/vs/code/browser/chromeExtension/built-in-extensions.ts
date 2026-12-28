// What a product around VS Code needs, and what VS Code offers neither to extensions nor to the page.

import { raceTimeout, timeout } from '../../../base/common/async.js';
import { Event } from '../../../base/common/event.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { URI } from '../../../base/common/uri.js';
import { Categories } from '../../../platform/action/common/actionCommonCategories.js';
import { Action2, registerAction2 } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../platform/configuration/common/configurationRegistry.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { SyncDescriptor } from '../../../platform/instantiation/common/descriptors.js';
import { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget, WillSaveStateReason } from '../../../platform/storage/common/storage.js';
import { ViewPaneContainer } from '../../../workbench/browser/parts/views/viewPaneContainer.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { Extensions, IViewContainersRegistry, ViewContainerLocation } from '../../../workbench/common/views.js';
import { SaveReason } from '../../../workbench/common/editor.js';
import { IExtensionService } from '../../../workbench/services/extensions/common/extensions.js';
import { WorkingCopyCapabilities } from '../../../workbench/services/workingCopy/common/workingCopy.js';
import { IWorkingCopyService } from '../../../workbench/services/workingCopy/common/workingCopyService.js';

/**
 * Puts the view container of an extension first in the activity bar. VS Code would put it last. The extension
 * still has to contribute it, with the same id.
 *
 * @param icon The address of an SVG file, or the name of one of VS Code's own icons.
 */
export function addFirstViewContainer(extensionViewContainer: string, title: string, icon: string): void {
	const id = `workbench.view.extension.${extensionViewContainer}`; // the name that VS Code gives it
	Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).registerViewContainer({
		id,
		title: { value: title, original: title },
		icon: icon.includes('/') ? URI.parse(icon) : ThemeIcon.fromId(icon),
		order: -1,
		hideIfEmpty: true,
		ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [id, { mergeViewWithContainerWhenSingleView: true }]),
	}, ViewContainerLocation.Sidebar);
}

/**
 * What the title of the window consists of, unless the user changes the setting `window.title`. As a normal
 * default for that setting, it would also replace the name in the search field at the top.
 */
export function setTitle(format: string): void {
	const { 'window.title': setting } = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).getConfigurationProperties();
	setting.default = setting.defaultDefaultValue = format;
}

let storageDefaults: Record<string, string> = {};

/**
 * Some choices of the user have no setting, for example which icons are hidden. VS Code only keeps them in its
 * storage. This sets the value for people who have not chosen anything yet.
 */
export function setStorageDefaults(values: Record<string, string>): void {
	storageDefaults = values;
}

class StorageDefaults {

	static readonly ID = 'chromeExtension.storageDefaults';

	constructor(@IStorageService storage: IStorageService) {
		for (const [key, value] of Object.entries(storageDefaults)) {
			if (storage.get(key, StorageScope.PROFILE) === undefined) {
				storage.store(key, value, StorageScope.PROFILE, StorageTarget.USER);
			}
		}
	}
}

registerWorkbenchContribution2(StorageDefaults.ID, StorageDefaults, WorkbenchPhase.BlockStartup);

/**
 * Lets an extension decide whether the browser asks "Leave site?" before the tab closes. This uses VS Code's own
 * setting for it, but only in memory. If the user has chosen "never", it stays that way.
 */
CommandsRegistry.registerCommand('_editor.confirmBeforeClose', (accessor, confirm: boolean) => {
	const configuration = accessor.get(IConfigurationService);
	if (configuration.inspect('window.confirmBeforeClose').userValue === 'never') {
		confirm = false;
	}
	return configuration.updateValue('window.confirmBeforeClose', confirm ? 'always' : undefined, ConfigurationTarget.MEMORY);
});

/** VS Code writes a second after the last letter what is not saved. */
const BACKUP_DELAY = 1200;

/**
 * Writes down everything that comes back when the window is opened again: tabs, the arrangement, and text that is not
 * saved. VS Code does that now and then, and a browser does not wait for it when a page goes away.
 */
CommandsRegistry.registerCommand('_editor.keep', async accessor => {
	const [storage, workingCopies] = [accessor.get(IStorageService), accessor.get(IWorkingCopyService)];
	if (workingCopies.hasDirty) {
		await timeout(BACKUP_DELAY);
	}
	await storage.flush(WillSaveStateReason.SHUTDOWN);
});

/** The paths of all files that are not saved. With `save`, it saves first what it can, and one without a path cannot. */
CommandsRegistry.registerCommand('_editor.unsaved', async (accessor, save: unknown) => {
	const workingCopies = accessor.get(IWorkingCopyService);
	if (save === true) {
		const named = workingCopies.dirtyWorkingCopies.filter(({ capabilities }) => !(capabilities & WorkingCopyCapabilities.Untitled));
		await Promise.allSettled(named.map(one => one.save({ reason: SaveReason.EXPLICIT })));
	}
	return workingCopies.dirtyWorkingCopies.map(({ capabilities, name, resource }) => capabilities & WorkingCopyCapabilities.Untitled ? name : resource.path);
});

/**
 * VS Code only has this command in its desktop version. In a browser, people would have to load the page again
 * when the extensions have crashed, and everything else that runs in the page would end with them.
 */
registerAction2(class extends Action2 {

	constructor() {
		super({
			id: 'workbench.action.restartExtensionHost',
			title: { value: 'Restart Extension Host', original: 'Restart Extension Host' },
			category: Categories.Developer,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor, scheme?: unknown): Promise<void> {
		const extensionService = accessor.get(IExtensionService);
		const files = accessor.get(IFileService);
		const waitFor = scheme === 'file' || scheme === 'cauldron-home' || scheme === 'volume' ? scheme : undefined;
		const previous = waitFor && files.getProvider(waitFor);
		if (!await extensionService.stopExtensionHosts('An explicit request')) {
			if (waitFor) {
				throw new Error('Extension host restart refused.');
			}
			return;
		}
		await extensionService.startExtensionHosts();
		// The web host starts before its providers register. Save chooses Save As in that gap.
		if (waitFor) {
			const current = files.getProvider(waitFor);
			if (current && current !== previous) {
				return;
			}
			const ready = Event.toPromise(Event.filter(files.onDidChangeFileSystemProviderRegistrations,
				e => e.added && e.scheme === waitFor && e.provider !== previous));
			if (!await raceTimeout(ready, 25_000, () => ready.cancel())) {
				throw new Error('File provider unavailable.');
			}
		}
	}
});
