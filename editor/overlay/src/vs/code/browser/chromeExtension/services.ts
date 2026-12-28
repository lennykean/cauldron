import { FileAccess, Schemas } from '../../../base/common/network.js';
import { getNLSLanguage, getNLSMessages } from '../../../nls.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../platform/instantiation/common/extensions.js';
import { ILabelService, Verbosity } from '../../../platform/label/common/label.js';
import { WebWorkerDescriptor } from '../../../platform/webWorker/browser/webWorkerDescriptor.js';
import { IWebWorkerService } from '../../../platform/webWorker/browser/webWorkerService.js';
import { WebWorkerService } from '../../../platform/webWorker/browser/webWorkerServiceImpl.js';
import { isWorkspace, isWorkspaceIdentifier } from '../../../platform/workspace/common/workspace.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { FetchFileSystemProvider } from '../../../workbench/services/extensions/browser/webWorkerFileSystemProvider.js';
import { LabelService } from '../../../workbench/services/label/common/labelService.js';
import type { IWorkerStart } from './workerMain.js';

/**
 * VS Code starts its workers from a `blob:` address that imports the real script. On an extension page
 * Chrome allows the worker, but blocks the import. This starts every worker from a packed file instead.
 */
class ExtensionPageWebWorkerService extends WebWorkerService {

	protected override _createWorker(descriptor: WebWorkerDescriptor): Promise<Worker> {
		const main = FileAccess.asBrowserUri('vs/code/browser/chromeExtension/workerMain.js').toString(true);
		const worker = new Worker(main, { name: descriptor.label, type: 'module' });
		const start: IWorkerStart = {
			script: this.getWorkerUrl(descriptor),
			nlsMessages: getNLSMessages(),
			nlsLanguage: getNLSLanguage(),
			fileRoot: globalThis._VSCODE_FILE_ROOT,
			product: globalThis._VSCODE_PRODUCT_JSON,
		};
		worker.postMessage(start);
		return new Promise<Worker>((resolve, reject) => {
			worker.onmessage = e => {
				if (e.data?.type === 'vscode-worker-ready') {
					worker.onmessage = null;
					worker.onerror = null;
					resolve(worker);
				}
			};
			worker.onerror = reject;
		});
	}
}

registerSingleton(IWebWorkerService, ExtensionPageWebWorkerService, InstantiationType.Delayed);

/**
 * VS Code reads the files of its built-in extensions (themes, grammars, snippets) with `fetch` if their
 * address starts with `http:` or `https:`. This does the same for `chrome-extension:`.
 */
class PackedFiles {

	static readonly ID = 'chromeExtension.packedFiles';

	constructor(@IFileService fileService: IFileService) {
		fileService.registerProvider('chrome-extension', new FetchFileSystemProvider());
	}
}

registerWorkbenchContribution2(PackedFiles.ID, PackedFiles, WorkbenchPhase.BlockStartup);

/**
 * "Cauldron (Workspace)" would stand at the top, although nobody has opened a workspace: the page always has one,
 * see `workspace` in page/open-editor.ts. It is kept next to the settings, and only needs its name.
 */
class ShortLabelService extends LabelService {

	override getWorkspaceLabel(...[workspace, options]: Parameters<ILabelService['getWorkspaceLabel']>): string {
		const file = isWorkspace(workspace) ? workspace.configuration : isWorkspaceIdentifier(workspace) ? workspace.configPath : undefined;
		return super.getWorkspaceLabel(workspace, file?.scheme === Schemas.vscodeUserData ? { ...options, verbose: Verbosity.SHORT } : options);
	}
}

registerSingleton(ILabelService, ShortLabelService, InstantiationType.Delayed);
