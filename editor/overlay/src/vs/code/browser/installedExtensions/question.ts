// The question for those whose extensions could start no programs until now: see consent.ts.

import { Disposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { IDialogService } from '../../../platform/dialogs/common/dialogs.js';
import { IExtensionManagementService, IGlobalExtensionEnablementService } from '../../../platform/extensionManagement/common/extensionManagement.js';
import { ExtensionType } from '../../../platform/extensions/common/extensions.js';
import { Severity } from '../../../platform/notification/common/notification.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { EnablementState, IWorkbenchExtensionEnablementService } from '../../../workbench/services/extensionManagement/common/extensionManagement.js';
import { hasAnswered, waitsForAnswer } from './consent.js';
import { hasProject } from './wall.js';

class Question extends Disposable {
	static readonly ID = 'workbench.contrib.cauldronQuestionForExtensions';

	constructor(
		@IDialogService private readonly dialogService: IDialogService,
		@IExtensionManagementService private readonly extensionManagementService: IExtensionManagementService,
		@IGlobalExtensionEnablementService private readonly switchedOff: IGlobalExtensionEnablementService,
		@IWorkbenchExtensionEnablementService private readonly enablementService: IWorkbenchExtensionEnablementService,
	) {
		super();
		// Without a project, no installed extension runs.
		if (waitsForAnswer() && hasProject()) {
			this._register(extensionManagementService.onDidInstallExtensions(() => void this.ask()));
			void this.ask();
		}
	}

	private async ask(): Promise<void> {
		// One window asks, and the others wait for the answer there.
		await navigator.locks.request('cauldron.questionForExtensions', async () => {
			if (waitsForAnswer()) {
				const installed = await this.extensionManagementService.getInstalled(ExtensionType.User);
				const waiting = installed.filter(extension => this.enablementService.getEnablementState(extension) === EnablementState.DisabledByEnvironment);
				if (!waiting.length) {
					return;
				}
				const { result: isAllowed } = await this.dialogService.prompt<boolean>({
					type: Severity.Warning,
					message: localize('they can start programs', "Extensions can now start programs in the environment's container."),
					buttons: [{ label: localize('allow', "Allow"), run: () => true }],
					cancelButton: { label: localize('keep them off', "Keep Extensions Off"), run: () => false },
				});
				if (!isAllowed) {
					// As if somebody had switched each of them off, so that they can be switched on one by one.
					await Promise.all(waiting.map(({ identifier }) => this.switchedOff.disableExtension(identifier)));
				}
			}
			hasAnswered();
		});
	}
}
registerWorkbenchContribution2(Question.ID, Question, WorkbenchPhase.AfterRestored);
