// After a rebuild of its project, a window gets its extensions again, and one of them has the files. For a moment there
// are none, and the explorer keeps that as an error of the folder: it would show the folder as one of several.

import { Disposable } from '../../../base/common/lifecycle.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { IExplorerService } from '../../../workbench/contrib/files/browser/files.js';
import { ExplorerView } from '../../../workbench/contrib/files/browser/views/explorerView.js';
import { VIEW_ID } from '../../../workbench/contrib/files/common/files.js';
import { IViewsService } from '../../../workbench/services/views/common/viewsService.js';

class ExplorerWithFiles extends Disposable {

	static readonly ID = 'chromeExtension.explorerWithFiles';

	constructor(
		@IFileService files: IFileService,
		@IExplorerService explorer: IExplorerService,
		@IViewsService views: IViewsService,
	) {
		super();
		this._register(files.onDidChangeFileSystemProviderRegistrations(({ added, scheme }) => {
			const failed = explorer.roots.filter(root => root.resource.scheme === scheme && root.error);
			if (!added || failed.length === 0) {
				return;
			}
			for (const root of failed) {
				root.error = undefined;
			}
			void views.getActiveViewWithId<ExplorerView>(VIEW_ID)?.setTreeInput();
		}));
	}
}

registerWorkbenchContribution2(ExplorerWithFiles.ID, ExplorerWithFiles, WorkbenchPhase.AfterRestored);
