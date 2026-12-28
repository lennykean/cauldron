// Bridge checkpoint capture and recovery directly to VS Code's working-copy services.
// Never expose drafts as commands or overwrite Hot Exit entries on conflict.

import { bufferToReadable, readableToBuffer, streamToBuffer, VSBuffer, VSBufferReadable, VSBufferReadableStream } from '../../../base/common/buffer.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { isReadableStream } from '../../../base/common/stream.js';
import { URI } from '../../../base/common/uri.js';
import { InstantiationType, registerSingleton } from '../../../platform/instantiation/common/extensions.js';
import { IStorageService, WillSaveStateReason } from '../../../platform/storage/common/storage.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { BrowserWorkingCopyBackupService } from '../../../workbench/services/workingCopy/browser/workingCopyBackupService.js';
import { IWorkingCopy, IWorkingCopyBackupMeta, IWorkingCopyIdentifier, WorkingCopyCapabilities } from '../../../workbench/services/workingCopy/common/workingCopy.js';
import { IResolvedWorkingCopyBackup, IWorkingCopyBackupService } from '../../../workbench/services/workingCopy/common/workingCopyBackup.js';
import { IWorkingCopyService } from '../../../workbench/services/workingCopy/common/workingCopyService.js';

import {
	BackupRestoreConflictError,
	HotExitDrafts,
	restoreGenerationBackupsWithServices,
	workingCopyKey,
	type WorkbenchRestoreBackupEntry,
} from './editor-backup-restore-core.js';

import type {
	VerifyHotExit,
	WorkbenchBackedUpPayload,
	WorkbenchBackupBridge,
	WorkbenchCopyCleanEvent,
	WorkbenchDirtyWorkingCopy,
} from './editor-backup-types.js';

let activeContribution: WorkbenchBackupsContribution | undefined;
const cleanListeners = new Set<(event: WorkbenchCopyCleanEvent) => void>();
const hotExit = new HotExitDrafts();
let verifyHotExit: VerifyHotExit | undefined;

let pendingStartupRecovery:
	| { run: (bridge: WorkbenchBackupBridge) => Promise<void>; onFailure?: (error: unknown) => void }
	| undefined;
let startupRecoveryReady: Promise<void> = Promise.resolve();
let resolveStartupRecovery: (() => void) | undefined;

export function setStartupBackupRecovery(
	run: (bridge: WorkbenchBackupBridge) => Promise<void>,
	onFailure?: (error: unknown) => void,
): void {
	pendingStartupRecovery = { run, onFailure };
	startupRecoveryReady = new Promise<void>(resolve => {
		resolveStartupRecovery = resolve;
	});
}

class CauldronWorkingCopyBackupService extends BrowserWorkingCopyBackupService {

	override async getBackups(): Promise<IWorkingCopyIdentifier[]> {
		await startupRecoveryReady;
		return super.getBackups();
	}

	override async resolve<T extends IWorkingCopyBackupMeta>(identifier: IWorkingCopyIdentifier): Promise<IResolvedWorkingCopyBackup<T> | undefined> {
		await startupRecoveryReady;
		const backup = await super.resolve<T>(identifier);
		if (!backup) return;
		const meta = await hotExit.resolve(identifier, backup.meta, backup.value, async keys => {
			try {
				return await verifyHotExit?.(identifier.resource.toString(), identifier.typeId, keys) ?? [];
			} catch (error) {
				// A failed ownership check must never prevent VS Code from restoring the native text.
				console.warn('Editor backup ownership unavailable', error);
				return [];
			}
		});
		return { value: backup.value, meta };
	}

	override backup(identifier: IWorkingCopyIdentifier, content?: VSBufferReadableStream | VSBufferReadable, versionId?: number, meta?: IWorkingCopyBackupMeta, token?: CancellationToken): Promise<void> {
		const tagged = hotExit.metadata(identifier, meta);
		// VS Code drops all metadata if the preamble reaches its 10,000 character limit.
		const fits = !tagged?.cauldronCheckpointKeys || VSBuffer.fromString(`${identifier.resource} ${JSON.stringify({ ...tagged, typeId: identifier.typeId })}\n`).byteLength < 10000;
		if (!fits && tagged === meta) {
			return Promise.reject(new BackupRestoreConflictError('Hot Exit backup metadata too large'));
		}
		return super.backup(identifier, content, versionId, fits ? tagged : meta, token);
	}

	getBackupsRaw(): Promise<IWorkingCopyIdentifier[]> {
		return super.getBackups();
	}

	resolveRaw<T extends IWorkingCopyBackupMeta>(identifier: IWorkingCopyIdentifier): Promise<IResolvedWorkingCopyBackup<T> | undefined> {
		return super.resolve(identifier);
	}
}

registerSingleton(IWorkingCopyBackupService, CauldronWorkingCopyBackupService, InstantiationType.Eager);

class WorkbenchBackupsContribution extends Disposable {

	static readonly ID = 'chromeExtension.editorBackups';

	private readonly revisions = new Map<IWorkingCopy, number>();
	private readonly knownDirty = new Set<string>();
	private readonly recentlySaved = new Set<string>();

	constructor(
		@IWorkingCopyService private readonly workingCopyService: IWorkingCopyService,
		@IWorkingCopyBackupService private readonly workingCopyBackupService: IWorkingCopyBackupService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();
		activeContribution = this;
		for (const copy of this.workingCopyService.dirtyWorkingCopies) {
			this.revisions.set(copy, 1);
			this.knownDirty.add(workingCopyKey(copy.resource.toString(), copy.typeId));
		}
		this._register(this.workingCopyService.onDidChangeContent(copy => {
			this.revisions.set(copy, (this.revisions.get(copy) ?? 0) + 1);
		}));
		this._register(this.workingCopyService.onDidSave(({ workingCopy }) => {
			const key = workingCopyKey(workingCopy.resource.toString(), workingCopy.typeId);
			this.recentlySaved.add(key);
		}));
		this._register(this.workingCopyService.onDidChangeDirty(copy => {
			const id = copy.resource.toString();
			const typeId = copy.typeId;
			const key = workingCopyKey(id, typeId);
			if (copy.isDirty()) {
				this.recentlySaved.delete(key);
				if (!this.revisions.has(copy)) {
					this.revisions.set(copy, 1);
				}
				this.knownDirty.add(key);
			} else if (this.knownDirty.delete(key)) {
				const hotExitKeys = hotExit.clean(copy);
				// The window may dispose its backup listener before this turn ends.
				const listeners = [...cleanListeners];
				// Defer one microtask so an accompanying onDidSave in the same turn is distinguished from explicit discard.
				queueMicrotask(() => {
					const reason: 'save' | 'discard' = this.recentlySaved.delete(key) ? 'save' : 'discard';
					for (const listener of listeners) {
						try {
							listener({ id, typeId, reason, hotExitKeys });
						} catch {
							// Isolate listener errors.
						}
					}
				});
			}
		}));
		this._register(this.workingCopyService.onDidUnregister(copy => {
			this.revisions.delete(copy);
		}));

		if (pendingStartupRecovery) {
			const { run, onFailure } = pendingStartupRecovery;
			pendingStartupRecovery = undefined;
			const finish = resolveStartupRecovery;
			resolveStartupRecovery = undefined;
			void Promise.resolve()
				.then(() => run(getEditorBackups()))
				.catch(error => {
					onFailure?.(error);
				})
				.finally(() => {
					finish?.();
				});
		} else if (resolveStartupRecovery) {
			const finish = resolveStartupRecovery;
			resolveStartupRecovery = undefined;
			finish();
		}
	}

	override dispose(): void {
		if (activeContribution === this) {
			activeContribution = undefined;
		}
		super.dispose();
	}

	listDirty(): WorkbenchDirtyWorkingCopy[] {
		return this.workingCopyService.dirtyWorkingCopies.map(copy => {
			const id = copy.resource.toString();
			this.knownDirty.add(workingCopyKey(id, copy.typeId));
			const revision = this.revisions.get(copy) ?? 1;
			this.revisions.set(copy, revision);
			return {
				id,
				revision,
				untitled: Boolean(copy.capabilities & WorkingCopyCapabilities.Untitled),
				typeId: copy.typeId,
				hotExitKeys: hotExit.source(copy),
			};
		});
	}

	async captureCopy(id: string, typeId?: string): Promise<WorkbenchBackedUpPayload> {
		const matches = this.workingCopyService.dirtyWorkingCopies.filter(
			item => item.resource.toString() === id && (typeId === undefined || item.typeId === typeId),
		);
		if (matches.length === 0) {
			throw new Error(`Dirty working copy not found: ${id}`);
		}
		if (matches.length > 1) {
			throw new BackupRestoreConflictError(`Ambiguous dirty working copy for ${id}: multiple typeIds present`);
		}
		const copy = matches[0]!;
		const revision = this.revisions.get(copy) ?? 1;
		const backup = await copy.backup(CancellationToken.None);
		let buf: VSBuffer;
		if (!backup.content) {
			buf = VSBuffer.fromString('');
		} else if (isReadableStream(backup.content)) {
			buf = await streamToBuffer(backup.content);
		} else {
			buf = readableToBuffer(backup.content);
		}
		return {
			bytes: buf.buffer.slice(),
			typeId: copy.typeId,
			...(backup.meta ? { meta: { ...backup.meta } } : {}),
			persistHotExit: async key => {
				if (!copy.isDirty() || this.revisions.get(copy) !== revision) {
					throw new Error('Working copy changed during backup');
				}
				hotExit.checkpoint(copy, key);
				await this.workingCopyBackupService.backup(copy, bufferToReadable(buf), revision, backup.meta, CancellationToken.None);
			},
		};
	}

	async flushStorage(): Promise<void> {
		await this.storageService.flush(WillSaveStateReason.SHUTDOWN);
	}

	async restoreGenerationBackups(entries: readonly WorkbenchRestoreBackupEntry[]): Promise<void> {
		const rawBackupService =
			this.workingCopyBackupService instanceof CauldronWorkingCopyBackupService
				? this.workingCopyBackupService
				: undefined;
		await restoreGenerationBackupsWithServices(
			{
				dirtyWorkingCopies: () => this.workingCopyService.dirtyWorkingCopies,
				onDidChangeDirty: listener => this.workingCopyService.onDidChangeDirty(listener),
				onDidChangeContent: listener => this.workingCopyService.onDidChangeContent(listener),
				getBackups: async () =>
					(await (rawBackupService ? rawBackupService.getBackupsRaw() : this.workingCopyBackupService.getBackups())).map(item => ({
						id: item.resource.toString(),
						typeId: item.typeId,
					})),
				hasBackupSync: identifier =>
					this.workingCopyBackupService.hasBackupSync({
						resource: URI.parse(identifier.id),
						typeId: identifier.typeId,
					}),
				resolveBackup: async identifier => {
					const target = { resource: URI.parse(identifier.id), typeId: identifier.typeId };
					const existing = await (rawBackupService
						? rawBackupService.resolveRaw(target)
						: this.workingCopyBackupService.resolve(target));
					if (!existing) {
						return undefined;
					}
					return { bytes: (await streamToBuffer(existing.value)).buffer, meta: existing.meta };
				},
				backup: async (identifier, bytes, meta) => {
					await this.workingCopyBackupService.backup(
						{ resource: URI.parse(identifier.id), typeId: identifier.typeId },
						bufferToReadable(VSBuffer.wrap(bytes)),
						undefined,
						meta,
						CancellationToken.None,
					);
				},
				flushStorage: async () => {
					await this.storageService.flush(WillSaveStateReason.SHUTDOWN);
				},
			},
			entries,
		);
	}
}

registerWorkbenchContribution2(WorkbenchBackupsContribution.ID, WorkbenchBackupsContribution, WorkbenchPhase.BlockStartup);

function requireContribution(): WorkbenchBackupsContribution {
	if (!activeContribution) {
		throw new Error('Workbench backup service is not ready');
	}
	return activeContribution;
}

export function getEditorBackups(): WorkbenchBackupBridge {
	return {
		listDirty: () => requireContribution().listDirty(),
		captureCopy: (id, typeId) => requireContribution().captureCopy(id, typeId),
		flushStorage: () => requireContribution().flushStorage(),
		restoreGenerationBackups: (entries: readonly WorkbenchRestoreBackupEntry[]) =>
			requireContribution().restoreGenerationBackups(entries),
		onDidClean(listener: (event: WorkbenchCopyCleanEvent) => void): () => void {
			cleanListeners.add(listener);
			return () => {
				cleanListeners.delete(listener);
			};
		},
		verifyHotExitWith(verify) {
			verifyHotExit = verify;
			return () => {
				if (verifyHotExit === verify) verifyHotExit = undefined;
			};
		},
	};
}
