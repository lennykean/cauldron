// An installed extension that wants to replace itself with a package that it has downloaded into the project. On a computer,
// it may do that without a question. Here, the package comes from a container, and whatever runs there can have changed it.
// So a person decides, each time, and the package only runs in this project: see replaced.ts.
//
// All installed extensions run in one worker. `by` is what that worker says, so one of them could ask in the name of
// another one. That gives it nothing new: they can already change each other there.

import { Disposable } from '../../../base/common/lifecycle.js';
import { basename } from '../../../base/common/resources.js';
import * as semver from '../../../base/common/semver/semver.js';
import type { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { areSameExtensions } from '../../../platform/extensionManagement/common/extensionManagementUtil.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import { IExtensionsWorkbenchService } from '../../../workbench/contrib/extensions/common/extensions.js';
import { IExtensionService } from '../../../workbench/services/extensions/common/extensions.js';
import { projectOfWindow } from './builtIns.js';
import { fileAt } from './fileAddress.js';
import { Candidate, FromFile } from './fromFile.js';
import { keepFile } from './packs.js';
import { quoted, Refused, setReplacer } from './reach.js';
import { isReplacement, remember, replacementOf } from './replaced.js';

class Replacing extends Disposable {

	/** One at a time, because each can read half a gigabyte. */
	private isBusy = false;
	/** The person has said no. The next question comes after the page has been loaded again. */
	private readonly refused = new Set<string>();

	constructor(
		@IExtensionService private readonly extensionService: IExtensionService,
		@IExtensionsWorkbenchService private readonly extensionsWorkbenchService: IExtensionsWorkbenchService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@ILogService private readonly logService: ILogService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();
	}

	/** `name` is how people know the installed one. What the package calls itself does not count. */
	async replace(by: string, name: string, source: URI): Promise<void> {
		if (!projectOfWindow()) {
			throw new Refused('This window has no environment for which an extension could be replaced');
		}
		if (this.refused.has(by.toLowerCase())) {
			throw new Refused(`Somebody has decided that ${by} does not replace itself`);
		}
		if (this.isBusy) {
			throw new Refused('An installed extension cannot replace itself while another package is being installed');
		}
		this.isBusy = true;
		try {
			const files = this.instantiationService.createInstance(FromFile);
			const candidate = await files.read(source, quoted(basename(source), 80));
			this.check(by, candidate);
			const running = this.running(by);
			if (running && isReplacement(running) && replacementOf(by)?.hash === candidate.hash) {
				return;
			}
			// Somebody has agreed to these bytes already, if the one of the store runs again: it was switched off and on.
			if (replacementOf(by)?.hash !== candidate.hash) {
				if (!await this.ask(name, candidate)) {
					this.refused.add(by.toLowerCase());
					throw new Refused(`Somebody has decided that ${by} does not replace itself`);
				}
				await files.bring(candidate, false, () => this.keep(by, candidate));
			}
		} finally {
			this.isBusy = false;
		}
		// Whoever has asked hears that it is done, and can write that down, before its worker ends.
		setTimeout(() => this.restart().catch(error => this.logService.error(error)), 1000);
	}

	private running(id: string): IExtensionDescription | undefined {
		return this.extensionService.extensions.find(({ identifier }) => areSameExtensions({ id: identifier.value }, { id }));
	}

	private check(by: string, { id, manifest }: Candidate): void {
		if (!areSameExtensions({ id }, { id: by })) {
			throw new Refused(`An installed extension can only replace itself, and this is ${id}`);
		}
		const { version } = this.running(by) ?? {};
		if (!version || semver.lt(manifest.version, version)) {
			throw new Refused(`An installed extension can only replace itself with the same version or a newer one, and ${manifest.version} is older than ${version}`);
		}
	}

	/** A notice, and no dialog: nobody has clicked at anything that asks for this. */
	private ask(name: string, { fileName, manifest, brought, notInStore }: Candidate): Promise<boolean> {
		const message = [
			localize('wants to replace itself', "'{0}' wants to replace itself with version {1}, from a file in this environment ({2}). Only install it if you trust this environment.", name, manifest.version, fileName),
			brought.length > 0 && localize('brings others too', "Also installs from Open VSX: {0}.", brought.map(({ identifier }) => identifier.id).join(', ')),
			notInStore.length > 0 && localize('others are not there', "Not in Open VSX for these containers: {0}.", notInStore.join(', ')),
			localize('starts again', "All extensions restart, which ends debugging."),
		].filter(line => !!line).join(' ');
		return new Promise(done => {
			const notice = this.notificationService.prompt(Severity.Warning, message, [
				{ label: localize('install here', "Install in This Environment"), run: () => done(true) },
				{ label: localize('do not install', "Don't Install"), run: () => done(false) },
			], { sticky: true });
			this._register(notice.onDidClose(() => done(false)));
		});
	}

	/** The bytes that somebody has just been asked about. Nothing reads the file a second time. */
	private async keep(by: string, { file, hash, manifest }: Candidate): Promise<void> {
		await keepFile(hash, file);
		const listed = this.extensionsWorkbenchService.local.find(({ identifier }) => areSameExtensions(identifier, { id: by }))?.local;
		await remember(by, { hash, version: manifest.version }, listed && fileAt(listed.location)?.hash);
	}

	private async restart(): Promise<void> {
		if (await this.extensionService.stopExtensionHosts(localize('replaced itself', "An extension has replaced itself."))) {
			await this.extensionService.startExtensionHosts();
		}
	}
}

let replacing: Replacing | undefined;
setReplacer((services, ...asked) => (replacing ??= services.createInstance(Replacing)).replace(...asked));
