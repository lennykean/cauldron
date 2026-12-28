import type { WorkbenchRestoreBackupEntry } from './editor-backup-restore-core.js';

export type { WorkbenchRestoreBackupEntry };

export interface WorkbenchDirtyWorkingCopy {
	id: string;
	revision: number;
	untitled: boolean;
	typeId: string;
	hotExitKeys?: readonly string[];
}

export interface WorkbenchBackedUpPayload {
	bytes: Uint8Array;
	typeId: string;
	meta?: Record<string, unknown>;
	persistHotExit(backupKey: string): Promise<void>;
}

export interface WorkbenchCopyCleanEvent {
	id: string;
	typeId: string;
	reason: 'save' | 'discard';
	hotExitKeys?: readonly string[];
}

export type VerifyHotExit = (id: string, typeId: string, keys: readonly string[]) => Promise<readonly string[]>;

export interface WorkbenchBackupBridge {
	listDirty(): WorkbenchDirtyWorkingCopy[];
	captureCopy(id: string, typeId?: string): Promise<WorkbenchBackedUpPayload>;
	flushStorage(): Promise<void>;
	restoreGenerationBackups(entries: readonly WorkbenchRestoreBackupEntry[]): Promise<void>;
	onDidClean(listener: (event: WorkbenchCopyCleanEvent) => void): () => void;
	verifyHotExitWith?(verify: VerifyHotExit): () => void;
}
