// An explicit Format Document can arrive while the configured extension is still
// starting. The normal selector would then offer to replace it with another one.
import { DisposableStore } from '../../../base/common/lifecycle.js';
import type { IActiveCodeEditor } from '../../../editor/browser/editorBrowser.js';
import { ILanguageFeaturesService } from '../../../editor/common/services/languageFeatures.js';
import { CodeEditorStateFlag, EditorStateCancellationTokenSource } from '../../../editor/contrib/editorState/browser/editorState.js';
import { localize } from '../../../nls.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { ExtensionIdentifier } from '../../../platform/extensions/common/extensions.js';
import type { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../workbench/services/editor/common/editorService.js';
import { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../workbench/services/extensionManagement/common/extensionManagement.js';
import { IExtensionService } from '../../../workbench/services/extensions/common/extensions.js';
import { whenStarted } from './starting.js';

export async function withFormatter(accessor: ServicesAccessor, editor: IActiveCodeEditor, format: (state?: EditorStateCancellationTokenSource) => Promise<void>): Promise<void> {
	const model = editor.getModel();
	const configuration = accessor.get(IConfigurationService);
	const setting = 'editor.defaultFormatter';
	const scope = { resource: model.uri, overrideIdentifier: model.getLanguageId() };
	const chosen = configuration.getValue<string | null>(setting, scope);
	const extensions = accessor.get(IExtensionService);
	const extension = chosen && extensions.extensions.find(e => ExtensionIdentifier.equals(e.identifier, chosen));
	const pending = extension && whenStarted(extension);
	if (!pending) {
		return format();
	}

	const notifications = accessor.get(INotificationService);
	const features = accessor.get(ILanguageFeaturesService);
	const documents = features.documentFormattingEditProvider;
	const ranges = features.documentRangeFormattingEditProvider;
	// A range provider also serves whole files. Keep the underlying registration
	// for comparison, since VS Code creates a fresh wrapper on each lookup.
	const providers = () => [...documents.ordered(model), ...ranges.ordered(model)]
		.filter(provider => ExtensionIdentifier.equals(provider.extensionId, chosen));

	const waiting = new DisposableStore();
	try {
		const state = waiting.add(new EditorStateCancellationTokenSource(editor, CodeEditorStateFlag.Value | CodeEditorStateFlag.Position | CodeEditorStateFlag.Selection));
		const cancel = () => state.cancel();
		waiting.add(editor.onDidDispose(cancel));
		waiting.add(model.onWillDispose(cancel));
		waiting.add(model.onDidChangeLanguage(cancel));
		waiting.add(accessor.get(IEditorService).onDidActiveEditorChange(cancel));
		waiting.add(configuration.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(setting, scope)) cancel();
		}));
		waiting.add(extensions.onWillStop(cancel));
		waiting.add(extensions.onDidChangeExtensions(e => {
			if (e.removed.includes(extension)) cancel();
		}));
		waiting.add(accessor.get(IWorkbenchExtensionEnablementService).onEnablementChanged(list => {
			if (list.some(e => ExtensionIdentifier.equals(e.identifier.id, chosen))) cancel();
		}));
		waiting.add(accessor.get(IWorkbenchExtensionManagementService).onUninstallExtension(e => {
			if (ExtensionIdentifier.equals(e.identifier.id, chosen)) cancel();
		}));

		// Registration can precede the end of activation by any length of time.
		// Keep the registration that handles the request. One extension may
		// register a whole-file provider while its range provider is working.
		let selected = providers().at(0);
		await new Promise<void>(resolve => {
			waiting.add(state.token.onCancellationRequested(() => resolve()));
			waiting.add(pending(success => {
				if (!success) cancel();
				resolve();
			}));
			const check = () => {
				// A cancelled request no longer owns the editor, even if its
				// provider unregisters before the cancellation reaches the host.
				if (state.token.isCancellationRequested) return;
				const current = providers();
				if (selected && !current.includes(selected)) {
					cancel();
					notifications.info(localize('formatterChanged', "Formatter changed. Run Format Document again."));
				} else if (!selected && current.length) {
					selected = current[0];
					resolve();
				}
			};
			waiting.add(documents.onDidChange(check));
			waiting.add(ranges.onDidChange(check));
			if (selected) resolve();
		});
		if (state.token.isCancellationRequested) {
			return;
		}
		// Match VS Code's document-first choice at the instant format() takes
		// its snapshot, even if another registration arrived in the meantime.
		selected = providers().at(0);
		// An extension that finished without a match gets VS Code's usual
		// explanation and the option to choose another formatter.
		if (!selected) {
			return format();
		}
		await format(state);
	} finally {
		waiting.dispose();
	}
}
