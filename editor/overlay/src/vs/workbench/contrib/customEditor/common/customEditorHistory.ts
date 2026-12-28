// Keeps what a file had on disk before an editor of an extension saves it, and warns once if a non-empty file becomes empty.
//
// VS Code's own WorkingCopyHistoryTracker only tracks stored text files after a save. Custom editors (such as image or
// diagram editors) and the first save of a custom text editor can overwrite a file with zero bytes and leave nothing in
// Local History.

import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { IExpression } from '../../../../base/common/glob.js';
import { Schemas } from '../../../../base/common/network.js';
import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { FileOperationResult, IFileService, IFileStatWithMetadata, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { SaveSource, SaveSourceRegistry } from '../../../common/editor.js';
import { ResourceGlobMatcher } from '../../../common/resources.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IWorkingCopyHistoryEntry, IWorkingCopyHistoryService } from '../../../services/workingCopy/common/workingCopyHistory.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { ICustomEditorModel, ICustomEditorService } from './customEditor.js';

const BEFORE_SAVE_SOURCE = SaveSourceRegistry.registerSource('customEditor.beforeSave', localize('customEditor.beforeSave', "Before Save"));
const BEFORE_RESTORE_SOURCE = SaveSourceRegistry.registerSource('customEditor.beforeRestore', localize('customEditor.beforeRestore', "Before Restore"));

const SETTINGS = {
	ENABLED: 'workbench.localHistory.enabled',
	SIZE_LIMIT: 'workbench.localHistory.maxFileSize',
	EXCLUDES: 'workbench.localHistory.exclude',
} as const;

/** Default per-file limits for custom editor snapshots when the user has not set `workbench.localHistory.maxFileSize`. */
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES_PER_FILE = 40 * 1024 * 1024;
const LARGE_FILE_BYTES = 4 * 1024 * 1024;
/** A busy IndexedDB must never hold up a save. */
const COPY_TIMEOUT_MS = 1000;
/** Extra pre-save copy allowance per MiB for multi-megabyte files, capped at 10 s. */
const COPY_TIMEOUT_PER_MIB_MS = 150;
const MAX_COPY_TIMEOUT_MS = 10_000;
const PRUNE_TIMEOUT_MS = 2000;

const warnedEmptySaves = new Set<string>();

export interface CustomEditorSaveTarget {
	readonly resource: URI;
	readonly extensionId: ExtensionIdentifier | undefined;
	readonly viewType: string;
}

function maxFileBytesFor(resource: URI, configurationService: IConfigurationService): number {
	const inspected = configurationService.inspect<number>(SETTINGS.SIZE_LIMIT, { resource });
	const configuredKB = inspected.workspaceFolderValue ?? inspected.workspaceValue ?? inspected.userLocalValue ?? inspected.userRemoteValue ?? inspected.userValue;
	if (typeof configuredKB === 'number') {
		return configuredKB > 0 ? configuredKB * 1024 : 0;
	}
	return DEFAULT_MAX_FILE_BYTES;
}

function isTrackableScheme(resource: URI, pathService: IPathService): boolean {
	return resource.scheme === pathService.defaultUriScheme
		|| resource.scheme === Schemas.vscodeUserData
		|| resource.scheme === Schemas.inMemory;
}

function isExcluded(resource: URI, configurationService: IConfigurationService, contextService: IWorkspaceContextService): boolean {
	const matcher = new ResourceGlobMatcher(
		root => configurationService.getValue<IExpression>(SETTINGS.EXCLUDES, { resource: root }),
		() => false,
		contextService,
		configurationService
	);
	try {
		return matcher.matches(resource);
	} finally {
		matcher.dispose();
	}
}

async function statFile(fileService: IFileService, resource: URI): Promise<IFileStatWithMetadata | undefined> {
	try {
		const stat = await fileService.resolve(resource, { resolveMetadata: true });
		return stat.isDirectory ? undefined : stat;
	} catch {
		return undefined;
	}
}

async function sameFileContent(
	fileService: IFileService,
	resource: URI,
	resourceSize: number,
	other: URI,
	token: CancellationToken,
): Promise<boolean> {
	const otherStat = await statFile(fileService, other);
	if (token.isCancellationRequested || !otherStat || otherStat.size !== resourceSize) {
		return false;
	}
	try {
		const [current, existing] = await Promise.all([
			fileService.readFile(resource),
			fileService.readFile(other),
		]);
		return !token.isCancellationRequested && current.value.equals(existing.value);
	} catch {
		return false;
	}
}

/** Keeps the newest entry always and drops the oldest ones until the file's Timeline copies fit in MAX_TOTAL_BYTES_PER_FILE. */
async function pruneHistoryEntries(
	fileService: IFileService,
	workingCopyHistoryService: IWorkingCopyHistoryService,
	resource: URI,
	token: CancellationToken,
): Promise<void> {
	if (token.isCancellationRequested) {
		return;
	}
	const entries = await workingCopyHistoryService.getEntries(resource, token);
	if (token.isCancellationRequested || entries.length <= 1) {
		return;
	}
	const stats = await Promise.all(entries.map(entry => statFile(fileService, entry.location)));
	if (token.isCancellationRequested) {
		return;
	}
	const toRemove: IWorkingCopyHistoryEntry[] = [];
	let keptBytes = 0;
	let overBudget = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const size = stats[i]?.size ?? 0;
		if (!overBudget && (i === entries.length - 1 || keptBytes + size <= MAX_TOTAL_BYTES_PER_FILE)) {
			keptBytes += size;
		} else {
			overBudget = true;
			toRemove.push(entries[i]);
		}
	}
	for (const old of toRemove) {
		if (token.isCancellationRequested) {
			return;
		}
		await workingCopyHistoryService.removeEntry(old, token);
	}
}

async function pruneWithLimit(
	fileService: IFileService,
	workingCopyHistoryService: IWorkingCopyHistoryService,
	resource: URI,
	logService: ILogService,
	limitMs: number | undefined,
): Promise<void> {
	const cts = new CancellationTokenSource();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const work = pruneHistoryEntries(fileService, workingCopyHistoryService, resource, cts.token).catch(error => {
			logService.warn('[customEditorHistory] Failed to prune Timeline entries', error);
		});
		if (limitMs === undefined) {
			await work;
			return;
		}
		await Promise.race([
			work,
			new Promise<void>(resolve => {
				timer = setTimeout(() => {
					cts.cancel();
					resolve();
				}, limitMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		cts.dispose();
	}
}

function copyDeadlineMs(sizeBytes: number, timeoutMs: number | undefined): number | undefined {
	if (timeoutMs === undefined) {
		return undefined;
	}
	const oneMiB = 1024 * 1024;
	if (sizeBytes <= oneMiB) {
		return timeoutMs;
	}
	return Math.min(MAX_COPY_TIMEOUT_MS, timeoutMs + Math.ceil(sizeBytes / oneMiB) * COPY_TIMEOUT_PER_MIB_MS);
}

interface SnapshotResult {
	readonly entry: IWorkingCopyHistoryEntry | undefined;
	readonly created: boolean;
}

async function findExistingCopy(
	fileService: IFileService,
	entries: readonly IWorkingCopyHistoryEntry[],
	resource: URI,
	resourceSize: number,
	checkAll: boolean,
	token: CancellationToken,
): Promise<IWorkingCopyHistoryEntry | undefined> {
	if (entries.length === 0) {
		return undefined;
	}
	if (!checkAll) {
		const latest = entries.at(-1)!;
		return resourceSize <= LARGE_FILE_BYTES && await sameFileContent(fileService, resource, resourceSize, latest.location, token)
			? latest
			: undefined;
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		if (token.isCancellationRequested) {
			return undefined;
		}
		if (await sameFileContent(fileService, resource, resourceSize, entries[i].location, token)) {
			return entries[i];
		}
	}
	return undefined;
}

async function copyFileIntoHistory(
	accessor: ServicesAccessor,
	resource: URI,
	stat: IFileStatWithMetadata,
	source: SaveSource,
	timestamp: number,
	timeoutMs: number | undefined,
): Promise<IWorkingCopyHistoryEntry | undefined> {
	const fileService = accessor.get(IFileService);
	const workingCopyHistoryService = accessor.get(IWorkingCopyHistoryService);
	const configurationService = accessor.get(IConfigurationService);
	const contextService = accessor.get(IWorkspaceContextService);
	const pathService = accessor.get(IPathService);
	const logService = accessor.get(ILogService);

	if (!isTrackableScheme(resource, pathService) || stat.size <= 0) {
		return undefined;
	}

	const cts = new CancellationTokenSource();
	let timedOut = false;

	const work = (async (): Promise<SnapshotResult> => {
		try {
			const entries = await workingCopyHistoryService.getEntries(resource, cts.token);
			if (cts.token.isCancellationRequested) {
				return { entry: undefined, created: false };
			}
			const existing = await findExistingCopy(fileService, entries, resource, stat.size, timeoutMs === undefined, cts.token);
			if (existing) {
				return { entry: existing, created: false };
			}
			if (cts.token.isCancellationRequested) {
				return { entry: undefined, created: false };
			}
			const enabled = configurationService.getValue<boolean>(SETTINGS.ENABLED, { resource }) !== false;
			const maxBytes = maxFileBytesFor(resource, configurationService);
			if (!enabled || stat.size > maxBytes || isExcluded(resource, configurationService, contextService)) {
				return { entry: undefined, created: false };
			}
			const entry = await workingCopyHistoryService.addEntry({ resource, source, timestamp }, cts.token);
			if (!entry) {
				return { entry: undefined, created: false };
			}
			return { entry, created: true };
		} catch (error) {
			logService.warn('[customEditorHistory] Failed to keep file in Timeline', error);
			return { entry: undefined, created: false };
		}
	})();

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = copyDeadlineMs(stat.size, timeoutMs);
	let result: SnapshotResult | undefined;
	try {
		if (deadline === undefined) {
			result = await work;
		} else {
			result = await Promise.race([
				work,
				new Promise<undefined>(resolve => {
					timer = setTimeout(() => {
						timedOut = true;
						cts.cancel();
						resolve(undefined);
					}, deadline);
				}),
			]);
			if (timedOut) {
				// If a copy was already in flight when the deadline passed, drop it so new content is never kept under an old name.
				void work.then(late => {
					if (late.created && late.entry) {
						void workingCopyHistoryService.removeEntry(late.entry, CancellationToken.None).catch(() => {});
					}
				});
				return undefined;
			}
		}
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		cts.dispose();
	}
	if (result?.created && result.entry) {
		// Prune outside the pre-save copy deadline so pruning never cancels or deletes the copy just saved.
		await pruneWithLimit(fileService, workingCopyHistoryService, resource, logService, timeoutMs === undefined ? undefined : PRUNE_TIMEOUT_MS);
	}
	return result?.entry;
}

/**
 * Keeps the current on-disk file in Timeline right before a restore overwrites it.
 * Returns true if the current file is empty, already/now kept in Timeline, or the person explicitly agreed to lose it.
 */
export async function keepFileBeforeRestore(
	instantiationService: IInstantiationService,
	resource: URI,
): Promise<boolean> {
	const { fileService, dialogService, logService, notificationService } = instantiationService.invokeFunction(accessor => ({
		fileService: accessor.get(IFileService),
		dialogService: accessor.get(IDialogService),
		logService: accessor.get(ILogService),
		notificationService: accessor.get(INotificationService),
	}));
	let currentStat: IFileStatWithMetadata;
	try {
		currentStat = await fileService.resolve(resource, { resolveMetadata: true });
	} catch (error) {
		if (toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) {
			return true;
		}
		logService.error('[customEditorHistory] Failed to check file before restore', error);
		notificationService.error(localize('restoreFailed', "Unable to restore '{0}'.", basename(resource)));
		return false;
	}
	if (currentStat.size === 0) {
		return true;
	}
	const kept = await instantiationService.invokeFunction(accessor =>
		copyFileIntoHistory(accessor, resource, currentStat, BEFORE_RESTORE_SOURCE, Date.now(), undefined)
	);
	if (kept) {
		return true;
	}
	const { confirmed } = await dialogService.confirm({
		type: 'warning',
		message: localize('confirmRestoreWithoutHistory', "Restore '{0}'?", basename(resource)),
		detail: localize('confirmRestoreWithoutHistoryDetail', "'{0}' cannot be kept in the Timeline, so its present content will be lost.", basename(resource)),
		primaryButton: localize({ key: 'restoreButtonLabel', comment: ['&& denotes a mnemonic'] }, "&&Restore"),
	});
	return confirmed;
}

async function restoreFromEmptyWarning(
	instantiationService: IInstantiationService,
	key: string,
	resource: URI,
	entry: IWorkingCopyHistoryEntry,
): Promise<void> {
	const { fileService, dialogService, notificationService, logService, customEditorService, workingCopyService } = instantiationService.invokeFunction(accessor => ({
		fileService: accessor.get(IFileService),
		dialogService: accessor.get(IDialogService),
		notificationService: accessor.get(INotificationService),
		logService: accessor.get(ILogService),
		customEditorService: accessor.get(ICustomEditorService),
		workingCopyService: accessor.get(IWorkingCopyService),
	}));
	// Custom documents use a separate working copy URI. Save As and reopening can also replace the original model.
	const hasUnsavedChanges = (models: readonly ICustomEditorModel[]) => {
		if (workingCopyService.isDirty(resource) || models.some(model => model.isDirty())) {
			notificationService.warn(localize('restoreUnsaved', "'{0}' has unsaved changes.", basename(resource)));
			return true;
		}
		return false;
	};
	try {
		// Read the copy to restore first so pruning or a missing copy can never empty or overwrite the file.
		const restored = await fileService.readFile(entry.location).catch(error => {
			logService.warn('[customEditorHistory] Failed to read Timeline copy before restore', error);
			return undefined;
		});
		if (!restored) {
			notificationService.error(localize('restoreCopyGone', "The earlier copy of '{0}' is no longer in the Timeline.", basename(resource)));
			return;
		}
		const currentStat = await fileService.resolve(resource, { resolveMetadata: true });
		if (currentStat.size > 0) {
			if (hasUnsavedChanges(await customEditorService.models.getAllModels(resource))) {
				return;
			}
			const { confirmed } = await dialogService.confirm({
				type: 'warning',
				message: localize('confirmRestoreNonEmpty', "Restore '{0}' from before the empty save?", basename(resource)),
				detail: localize('confirmRestoreNonEmptyDetail', "This replaces what is in the file now."),
				primaryButton: localize({ key: 'restoreButtonLabel', comment: ['&& denotes a mnemonic'] }, "&&Restore"),
			});
			if (!confirmed) {
				return;
			}
			if (!await keepFileBeforeRestore(instantiationService, resource)) {
				return;
			}
		}
		const targets = await customEditorService.models.getAllModels(resource);
		const latest = await fileService.resolve(resource, { resolveMetadata: true });
		if (hasUnsavedChanges(targets)) {
			return;
		}
		if (latest.etag !== currentStat.etag) {
			notificationService.warn(localize('restoreChanged', "'{0}' changed during restore.", basename(resource)));
			return;
		}
		await fileService.writeFile(resource, restored.value, { mtime: currentStat.mtime, etag: currentStat.etag });
		warnedEmptySaves.delete(key);
		const models = await customEditorService.models.getAllModels(resource);
		if (!hasUnsavedChanges(models)) {
			await Promise.all(models.map(model => model.revert({ force: true })));
		}
	} catch (error) {
		logService.error('[customEditorHistory] Failed to restore file', error);
		notificationService.error(localize('restoreFailed', "Unable to restore '{0}'.", basename(resource)));
	}
}

export async function saveWithCustomEditorHistory<T>(
	accessor: ServicesAccessor,
	target: CustomEditorSaveTarget,
	save: () => Promise<T>,
	saved: (result: T) => boolean,
): Promise<T> {
	// Resolve every service synchronously before the first await (ServicesAccessor is only valid synchronously).
	const fileService = accessor.get(IFileService);
	const pathService = accessor.get(IPathService);
	const notificationService = accessor.get(INotificationService);
	const extensionService = accessor.get(IExtensionService);
	const instantiationService = accessor.get(IInstantiationService);

	const { resource, extensionId, viewType } = target;
	let beforeStat: IFileStatWithMetadata | undefined;
	let historyEntry: IWorkingCopyHistoryEntry | undefined;

	if (isTrackableScheme(resource, pathService)) {
		beforeStat = await statFile(fileService, resource);
		if (beforeStat && beforeStat.size > 0) {
			historyEntry = await instantiationService.invokeFunction(a =>
				copyFileIntoHistory(a, resource, beforeStat!, BEFORE_SAVE_SOURCE, beforeStat!.mtime, COPY_TIMEOUT_MS)
			);
		}
	}

	const result = await save();
	if (!saved(result) || !beforeStat || beforeStat.size <= 0) {
		return result;
	}

	const afterStat = await statFile(fileService, resource);
	if (!afterStat || afterStat.size !== 0) {
		return result;
	}

	const key = `${(extensionId?.value ?? viewType).toLowerCase()}\0${resource.toString()}`;
	if (warnedEmptySaves.has(key)) {
		return result;
	}
	warnedEmptySaves.add(key);

	const extension = extensionId ? await extensionService.getExtension(extensionId.value) : undefined;
	const extensionName = extension?.displayName || extension?.name || extensionId?.value || viewType;
	const message = localize('customEditorSavedEmpty', "'{0}' saved {1} as an empty file.", extensionName, basename(resource));

	if (historyEntry) {
		const entry = historyEntry;
		notificationService.prompt(Severity.Warning, message, [{
			label: localize('restore', "Restore"),
			run: () => void restoreFromEmptyWarning(instantiationService, key, resource, entry),
		}]);
	} else {
		notificationService.warn(message);
	}

	return result;
}
