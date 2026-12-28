// A browser can close the page before VS Code's next idle save. Collect the layout while the window is still active.
import { RunOnceScheduler } from '../../../base/common/async.js';
import { onUnexpectedError } from '../../../base/common/errors.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { IStorageService } from '../../../platform/storage/common/storage.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { EditorCloseContext } from '../../../workbench/common/editor.js';
import { IEditorService } from '../../../workbench/services/editor/common/editorService.js';
import { IHostService } from '../../../workbench/services/host/browser/host.js';
import { IWorkbenchLayoutService, Parts } from '../../../workbench/services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../workbench/services/lifecycle/common/lifecycle.js';

class SaveLayout extends Disposable {

	static readonly ID = 'chromeExtension.saveLayout';

	constructor(
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
		@IEditorService editors: IEditorService,
		@IHostService host: IHostService,
		@ILifecycleService lifecycle: ILifecycleService,
		@IStorageService storage: IStorageService,
	) {
		super();
		// Several windows can have the same workspace. A background window must not replace the active layout.
		const active = () => layout.isRestored() && host.hasFocus && !lifecycle.willShutdown;
		let panelVisible = layout.isVisible(Parts.PANEL_PART);
		let closed = false;

		// A single command can close several editors and change which parts are visible.
		const save = this._register(new RunOnceScheduler(() => {
			const visible = layout.isVisible(Parts.PANEL_PART);
			const changed = closed || visible !== panelVisible;
			closed = false;
			panelVisible = visible;
			if (changed && active()) {
				void storage.flush().catch(onUnexpectedError);
			}
		}, 0));

		this._register(layout.onDidChangePartVisibility(({ partId, visible }) => {
			if (partId !== Parts.PANEL_PART || visible === panelVisible) {
				return;
			}
			if (active()) {
				save.schedule();
			} else {
				panelVisible = visible;
			}
		}));
		this._register(editors.onDidCloseEditor(({ context }) => {
			if (context === EditorCloseContext.UNKNOWN && active()) {
				closed = true;
				save.schedule();
			}
		}));
	}
}

registerWorkbenchContribution2(SaveLayout.ID, SaveLayout, WorkbenchPhase.BlockRestore);
