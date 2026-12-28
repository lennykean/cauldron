// Check every entry against Hot Exit and the live editor before restoring.
// Any conflict leaves the original drafts available for recovery.

export class BackupRestoreConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BackupRestoreConflictError';
	}
}

export interface WorkbenchRestoreBackupEntry {
	id: string;
	typeId?: string;
	backupKey: string;
	bytes: Uint8Array;
	meta?: Record<string, unknown>;
}

export interface RestoreWorkingCopyEventHandle {
	dispose(): void;
}

export interface RestoreWorkingCopy {
	isDirty(): boolean;
}

export interface RestoreBackupIdentifier {
	id: string;
	typeId: string;
}

export interface RestoreBackupServices {
	dirtyWorkingCopies(): readonly RestoreWorkingCopy[];
	onDidChangeDirty(listener: (copy: RestoreWorkingCopy) => void): RestoreWorkingCopyEventHandle;
	onDidChangeContent(listener: () => void): RestoreWorkingCopyEventHandle;
	getBackups(): Promise<readonly RestoreBackupIdentifier[]>;
	hasBackupSync(identifier: RestoreBackupIdentifier): boolean;
	resolveBackup(identifier: RestoreBackupIdentifier): Promise<{ bytes: Uint8Array; meta?: Record<string, unknown> } | undefined>;
	backup(identifier: RestoreBackupIdentifier, bytes: Uint8Array, meta?: Record<string, unknown>): Promise<void>;
	flushStorage(): Promise<void>;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) {
		return false;
	}
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
}

export function workingCopyKey(id: string, typeId: string): string {
	return `${id}\0${typeId}`;
}

function checkpointKeys(meta?: Record<string, unknown>): string[] | undefined {
	const keys = meta?.cauldronCheckpointKeys;
	if (Array.isArray(keys) && keys.length && keys.every(key => typeof key === 'string' && /^[a-f0-9]{24}_r\d+_[a-f0-9]{16}$/.test(key))) {
		return keys;
	}
	return undefined;
}

// Hot Exit also runs when the engine stays up and there is no pending recovery.
// Bind its checkpoint to the working copy that consumed the stream, never to a URI.
export class HotExitDrafts {
	private readonly sources = new WeakMap<object, readonly string[]>();
	private readonly checkpoints = new WeakMap<object, string>();

	checkpoint(copy: object, key: string): void {
		this.checkpoints.set(copy, key);
	}

	source(copy: object): readonly string[] | undefined {
		return this.sources.get(copy);
	}

	clean(copy: object): readonly string[] | undefined {
		const source = this.source(copy);
		this.sources.delete(copy);
		this.checkpoints.delete(copy);
		return source;
	}

	metadata(copy: object, meta?: Record<string, unknown>): Record<string, unknown> | undefined {
		const key = this.checkpoints.get(copy);
		const keys = key ? [key] : this.source(copy);
		return keys ? { ...meta, cauldronCheckpointKeys: keys } : meta;
	}

	async resolve<T extends Record<string, unknown>>(
		copy: object, meta: T | undefined, stream: { on(event: 'end', done: () => void): void },
		verify?: (keys: readonly string[]) => Promise<readonly string[]>,
	): Promise<T | undefined> {
		const keys = checkpointKeys(meta);
		if (!meta || !keys) {
			return meta;
		}
		// Other windows can consume this same native backup while its owner is still editing.
		// A later Save or Discard cannot acquire ownership just because that window closed.
		const eligible = verify ? await verify(keys) : keys;
		if (eligible.length) stream.on('end', () => this.sources.set(copy, eligible));
		const original = { ...meta };
		delete original.cauldronCheckpointKeys;
		return Object.keys(original).length ? original : undefined;
	}
}

export async function restoreGenerationBackupsWithServices(
	services: RestoreBackupServices,
	entries: readonly WorkbenchRestoreBackupEntry[],
): Promise<void> {
	// Empty selection is a safe no-op; never clear unrelated or newer Hot Exit backups.
	if (entries.length === 0) {
		return;
	}

	// Keep dirty state checked across the entire async check and write sequence.
	let dirtyActivitySeen = false;
	const assertNoDirtyEditors = () => {
		if (dirtyActivitySeen || services.dirtyWorkingCopies().length > 0) {
			throw new BackupRestoreConflictError('Cannot restore backups while unsaved editors are open');
		}
	};
	const dirtySub = services.onDidChangeDirty(copy => {
		if (copy.isDirty()) {
			dirtyActivitySeen = true;
		}
	});
	const contentSub = services.onDidChangeContent(() => {
		dirtyActivitySeen = true;
	});

	try {
		assertNoDirtyEditors();

		const existingIds = await services.getBackups();
		assertNoDirtyEditors();

		const existingKeySet = new Set<string>();
		const existingTypesByUri = new Map<string, Set<string>>();
		for (const item of existingIds) {
			existingKeySet.add(workingCopyKey(item.id, item.typeId));
			let set = existingTypesByUri.get(item.id);
			if (!set) {
				set = new Set<string>();
				existingTypesByUri.set(item.id, set);
			}
			set.add(item.typeId);
		}

		// Phase 1: Validate all entries and check pre-existing Hot Exit conflicts (including unreadable
		// damaged-header backups where resolve() returns undefined despite hasBackupSync/getBackups)
		// BEFORE writing anything.
		const seenTargets = new Map<string, {
			identifier: RestoreBackupIdentifier;
			bytes: Uint8Array;
			meta?: Record<string, unknown>;
			keys: Set<string>;
			existing: boolean;
		}>();
		const seenTypesByUri = new Map<string, Set<string>>();
		const toWrite: Array<{ identifier: RestoreBackupIdentifier; bytes: Uint8Array; meta?: Record<string, unknown> }> = [];

		for (const entry of entries) {
			assertNoDirtyEditors();
			const resolvedTypeId = entry.typeId ?? '';
			const existingTypes = existingTypesByUri.get(entry.id);
			if (existingTypes && [...existingTypes].some(t => t !== resolvedTypeId)) {
				throw new BackupRestoreConflictError(
					`Conflicting working-copy typeId for ${entry.id} (requested "${resolvedTypeId}")`,
				);
			}
			let requestedTypes = seenTypesByUri.get(entry.id);
			if (requestedTypes && [...requestedTypes].some(t => t !== resolvedTypeId)) {
				throw new BackupRestoreConflictError(`Ambiguous working-copy typeIds in restore batch for ${entry.id}`);
			}
			if (!requestedTypes) {
				requestedTypes = new Set<string>();
				seenTypesByUri.set(entry.id, requestedTypes);
			}
			requestedTypes.add(resolvedTypeId);

			const key = workingCopyKey(entry.id, resolvedTypeId);
			const incomingBytes = new Uint8Array(entry.bytes);
			const prevTarget = seenTargets.get(key);
			if (prevTarget) {
				if (!bytesEqual(prevTarget.bytes, incomingBytes)) {
					throw new BackupRestoreConflictError(`Conflicting duplicate restore entries for ${entry.id}`);
				}
				prevTarget.keys.add(entry.backupKey);
				continue;
			}

			const identifier: RestoreBackupIdentifier = { id: entry.id, typeId: resolvedTypeId };
			const existedBeforeResolve = existingKeySet.has(key) || services.hasBackupSync(identifier);
			const existing = await services.resolveBackup(identifier);
			assertNoDirtyEditors();
			if (existing) {
				if (!bytesEqual(existing.bytes, incomingBytes)) {
					throw new BackupRestoreConflictError(`Pre-existing Hot Exit backup differs for ${entry.id}`);
				}
			} else if (existedBeforeResolve || services.hasBackupSync(identifier)) {
				// VS Code workingCopyBackupService.resolve() can return undefined for a damaged/unreadable header
				// even when hasBackupSync() or getBackups() reports a pre-existing backup; refuse rather than overwrite!
				throw new BackupRestoreConflictError(`Pre-existing Hot Exit backup is unreadable for ${entry.id}`);
			}
			seenTargets.set(key, {
				identifier, bytes: incomingBytes, keys: new Set([entry.backupKey]),
				existing: !!existing, meta: existing ? existing.meta : entry.meta,
			});
		}

		// One Hot Exit entry may represent identical drafts from several closed views.
		// Complete its ownership before clearing pending recovery, keeping native metadata.
		for (const { identifier, bytes, meta, keys, existing } of seenTargets.values()) {
			const previous = existing && checkpointKeys(meta);
			if (previous) {
				if (previous.some(key => !keys.has(key))) {
					throw new BackupRestoreConflictError(`Pre-existing Hot Exit backup has a different owner for ${identifier.id}`);
				}
				if (new Set(previous).size === keys.size) {
					continue;
				}
			}
			toWrite.push({ identifier, bytes, meta: { ...meta, cauldronCheckpointKeys: [...keys] } });
		}

		// Phase 2: Write only non-conflicting entries, re-verifying dirty state before each commit.
		for (const item of toWrite) {
			assertNoDirtyEditors();
			await services.backup(item.identifier, item.bytes, item.meta);
			assertNoDirtyEditors();
		}
		if (toWrite.length > 0) {
			await services.flushStorage();
		}
	} finally {
		dirtySub.dispose();
		contentSub.dispose();
	}
}
