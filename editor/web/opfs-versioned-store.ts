// Single shared OPFS-backed versioned JSON store with Web Lock serialization, cross-tab BroadcastChannel
// sync, corrupt & malformed-but-parseable file protection (leaving disk untouched on refused edits and
// preserving exact raw bytes into non-overwriting .corrupt backups only on explicit recovery),
// monotonic epoch+version+seq snapshots, and stale-read/stale-write guards.

import { ValidationError } from './validation-error.ts';

export { ValidationError };

export interface VersionedRecord<T> {
  epoch: string;
  version: number;
  data: T;
}

export interface VersionedSnapshot<T> extends VersionedRecord<T> {
  /** Strictly monotonic per-store ordering token across versions and recovery epoch transitions. */
  seq: number;
}

export interface VersionedLoadResult<T> {
  epoch: string;
  version: number;
  /** Strictly monotonic per-store ordering token across versions and recovery epoch transitions. */
  seq: number;
  data: T;
  error?: string;
}

export interface MutateBackendOptions {
  recover?: boolean;
  minVersion?: number;
  expectedEpoch?: string;
}

export interface VersionedBackend<T> {
  read(folder: string): Promise<VersionedRecord<T> | undefined>;
  mutate(
    folder: string,
    updater: (current: T) => T,
    options?: MutateBackendOptions,
  ): Promise<VersionedRecord<T>>;
}

export interface VersionedNotifier<T> {
  post(folder: string, record: VersionedRecord<T>): void;
  subscribe(listener: (folder: string, record: VersionedRecord<T>) => void): () => void;
}

export class CorruptStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptStoreError';
  }
}

/** Maps storage and validation errors to direct, non-conversational UI strings (never raw RangeError/exceptions). */
export function formatStorageSaveError(error: unknown): string {
  if (error instanceof ValidationError || error instanceof CorruptStoreError) {
    return error.message;
  }
  if (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'QuotaExceededError') ||
    (error instanceof Error && error.name === 'QuotaExceededError')
  ) {
    return 'Storage full.';
  }
  return 'Save failed.';
}

const DEFAULT_EPOCH = 'default';

async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('OPFS is unavailable');
  }
  return await navigator.storage.getDirectory();
}

async function readFolderBytes(root: FileSystemDirectoryHandle, fileName: string): Promise<Uint8Array | undefined> {
  let handle: FileSystemFileHandle;
  try {
    handle = await root.getFileHandle(fileName);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
    throw error;
  }
  const file = await handle.getFile();
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new TextEncoder().encode(await file.text());
}

function decodeStoredUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SyntaxError('Malformed UTF-8 bytes');
  }
}

async function writeBytesAtomic(
  root: FileSystemDirectoryHandle, fileName: string, content: Uint8Array | string, create: boolean,
): Promise<void> {
  const handle = await root.getFileHandle(fileName, { create });
  let writable: FileSystemWritableFileStream | undefined;
  try {
    writable = await handle.createWritable();
    await writable.write(content as FileSystemWriteChunkType);
    await writable.close();
  } catch (error) {
    await writable?.abort().catch(() => {});
    // OPFS creates an empty file before opening the writer. While we still hold
    // the lock, remove only that placeholder. A failed close may have committed.
    if (create) {
      try {
        if ((await handle.getFile()).size === 0) await root.removeEntry(fileName);
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'OPFS write and cleanup failed');
      }
    }
    throw error;
  }
}

/** Allocates a backup filename (.corrupt, .corrupt.2, ...) without ever overwriting an existing copy. */
async function preserveRawCorruptBackup(
  root: FileSystemDirectoryHandle,
  baseCorruptName: string,
  rawBytes: Uint8Array,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? baseCorruptName : `${baseCorruptName}.${attempt}`;
    let exists = false;
    try {
      await root.getFileHandle(candidate);
      exists = true;
    } catch (error) {
      // A directory also occupies the name. Leave it untouched and try the next slot.
      if (error instanceof DOMException && error.name === 'TypeMismatchError') continue;
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
    if (!exists) {
      await writeBytesAtomic(root, candidate, rawBytes, true);
      return candidate;
    }
  }
}

async function withFolderWriteLock<T>(lockPrefix: string, folder: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return await navigator.locks.request(`${lockPrefix}:${folder}`, async () => await task());
  }
  return await task();
}

function nextSafeVersion(base: number): number {
  if (!Number.isSafeInteger(base) || base < 0 || base >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Version cannot safely advance');
  }
  const next = base + 1;
  if (!Number.isSafeInteger(next) || next <= base) {
    throw new Error('Version cannot safely advance');
  }
  return next;
}

export interface OpfsBackendConfig<T> {
  filePrefix: string;
  /** The original environment settings format predates epochs. */
  allowVersionOnly?: boolean;
  lockPrefix: string;
  defaultValue: () => T;
  normalize: (raw: unknown) => T;
  /** Strict parser for persisted JSON envelopes; must throw SyntaxError on malformed-but-parseable data. */
  parseStored?: (raw: unknown) => T;
  clone: (value: T) => T;
  corruptMessage: string;
}

interface StoredEnvelope {
  epoch?: unknown;
  version?: unknown;
  [key: string]: unknown;
}

function parseEnvelope<T>(bytes: Uint8Array, parser: (raw: unknown) => T, allowVersionOnly = false): VersionedRecord<T> {
  const text = decodeStoredUtf8(bytes);
  if (text.trim() === '') {
    throw new SyntaxError('Truncated stored file');
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Malformed JSON object');
  }
  const raw = parsed as StoredEnvelope;
  if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1) {
    throw new SyntaxError('Missing or malformed version field');
  }
  const epoch = allowVersionOnly && raw.epoch === undefined ? DEFAULT_EPOCH : raw.epoch;
  if (typeof epoch !== 'string' || epoch.length === 0) {
    throw new SyntaxError('Missing or malformed epoch field');
  }
  return { epoch, version: raw.version, data: parser(raw) };
}

export function createOpfsVersionedBackend<T extends object>(config: OpfsBackendConfig<T>): VersionedBackend<T> {
  const fileNameFor = (folder: string) => `${config.filePrefix}${encodeURIComponent(folder)}.json`;
  const corruptNameFor = (folder: string) => `${config.filePrefix}${encodeURIComponent(folder)}.corrupt`;
  const parsePayload = config.parseStored ?? config.normalize;

  return {
    async read(folder: string): Promise<VersionedRecord<T> | undefined> {
      const root = await opfsRoot();
      const bytes = await readFolderBytes(root, fileNameFor(folder));
      if (bytes === undefined) return undefined;
      return parseEnvelope(bytes, parsePayload, config.allowVersionOnly);
    },
    async mutate(
      folder: string,
      updater: (current: T) => T,
      options?: MutateBackendOptions,
    ): Promise<VersionedRecord<T>> {
      return await withFolderWriteLock(config.lockPrefix, folder, async () => {
        const root = await opfsRoot();
        const fileName = fileNameFor(folder);
        const bytes = await readFolderBytes(root, fileName);

        let current = config.defaultValue();
        let nextVersion: number;
        let epoch = DEFAULT_EPOCH;

        if (bytes !== undefined) {
          try {
            const parsed = parseEnvelope(bytes, parsePayload, config.allowVersionOnly);
            if (!options?.recover) {
              if (options?.expectedEpoch !== undefined && parsed.epoch !== options.expectedEpoch) {
                throw new Error('Stale epoch');
              }
              if (
                options?.minVersion !== undefined &&
                options.expectedEpoch === parsed.epoch &&
                parsed.version < options.minVersion
              ) {
                throw new Error('Version regression');
              }
              current = parsed.data;
              epoch = parsed.epoch;
              nextVersion = nextSafeVersion(parsed.version);
            } else {
              current = parsed.data;
              epoch = crypto.randomUUID();
              nextVersion = nextSafeVersion(Math.max(parsed.version, options.minVersion ?? 0));
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            if (!options?.recover) {
              // Keep original file intact and make no side-effect backup writes on refused ordinary edits.
              throw new CorruptStoreError(config.corruptMessage);
            }
            // Retain exact raw bytes in a non-overwriting backup before explicit recovery overwrites the file.
            await preserveRawCorruptBackup(root, corruptNameFor(folder), bytes);
            epoch = crypto.randomUUID();
            nextVersion = nextSafeVersion(Math.max(0, options.minVersion ?? 0));
          }
        } else {
          const minVer = Math.max(0, options?.minVersion ?? 0);
          if (!options?.recover && (minVer > 0 || options?.expectedEpoch !== undefined)) {
            // An unrelated edit must not replace a known record with defaults.
            throw new CorruptStoreError(config.corruptMessage);
          }
          epoch = options?.recover ? crypto.randomUUID() : DEFAULT_EPOCH;
          nextVersion = nextSafeVersion(minVer);
        }

        const nextData = config.normalize(updater(config.clone(current)));
        await writeBytesAtomic(root, fileName, JSON.stringify({ epoch, version: nextVersion, ...nextData }), bytes === undefined);
        return { epoch, version: nextVersion, data: config.clone(nextData) };
      });
    },
  };
}

export function createBroadcastVersionedNotifier<T>(
  channelName: string,
  normalize: (raw: unknown) => T,
): VersionedNotifier<T> {
  if (typeof BroadcastChannel === 'undefined') {
    return { post() {}, subscribe: () => () => {} };
  }
  return {
    post(folder: string, record: VersionedRecord<T>): void {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage({ type: channelName, folder, epoch: record.epoch, version: record.version, data: record.data });
      channel.close();
    },
    subscribe(listener: (folder: string, record: VersionedRecord<T>) => void): () => void {
      const channel = new BroadcastChannel(channelName);
      channel.onmessage = ({ data }: MessageEvent<{ type?: string; folder?: string; epoch?: string; version?: number; data?: unknown }>) => {
        if (data?.type === channelName && typeof data.folder === 'string' && typeof data.version === 'number') {
          let normalized: T;
          try {
            normalized = normalize(data.data);
          } catch {
            return;
          }
          listener(data.folder, {
            epoch: typeof data.epoch === 'string' && data.epoch.length > 0 ? data.epoch : DEFAULT_EPOCH,
            version: data.version,
            data: normalized,
          });
        }
      };
      return () => channel.close();
    },
  };
}

export interface VersionedStoreConfig<T> {
  folder: string;
  backend: VersionedBackend<T>;
  notifier: VersionedNotifier<T>;
  defaultValue: () => T;
  clone: (value: T) => T;
  readErrorMessage: string;
  onChange?: (data: T, version: number, seq: number) => void;
}

export class VersionedStoreCore<T> {
  readonly folder: string;
  readonly #backend: VersionedBackend<T>;
  readonly #notifier: VersionedNotifier<T>;
  readonly #defaultValue: () => T;
  readonly #clone: (value: T) => T;
  readonly #readErrorMessage: string;
  readonly #onChange?: (data: T, version: number, seq: number) => void;
  #unsubscribeRemote?: () => void;
  #writeChain: Promise<void> = Promise.resolve();
  #pendingWrite: Promise<void> = Promise.resolve();
  #epoch: string = DEFAULT_EPOCH;
  #lastVersion = -1;
  #stateSeq = 0;
  #reconcileInFlight?: Promise<void>;
  #reconcileNeeded = false;
  #current: T;

  constructor(config: VersionedStoreConfig<T>) {
    this.folder = config.folder;
    this.#backend = config.backend;
    this.#notifier = config.notifier;
    this.#defaultValue = config.defaultValue;
    this.#clone = config.clone;
    this.#readErrorMessage = config.readErrorMessage;
    this.#onChange = config.onChange;
    this.#current = config.defaultValue();

    this.#unsubscribeRemote = this.#notifier.subscribe((incomingFolder, record) => {
      if (incomingFolder !== this.folder) return;
      // While a disk reconcile is in flight, never adopt an incoming broadcast blindly
      // (a delayed old-epoch notice could race a recovery read); force a re-verify.
      if (this.#reconcileInFlight) {
        this.#reconcileNeeded = true;
        return;
      }
      // Fresh subscriber with no disk record yet must verify authoritative disk state first
      // so a delayed old-epoch broadcast can never beat a recovered record on disk.
      if (this.#lastVersion < 0) {
        void this.#reconcileFromDisk();
        return;
      }
      if (record.epoch === this.#epoch) {
        if (record.version > this.#lastVersion) {
          this.#adopt(record);
        }
        return;
      }
      // Epoch transition or reordered cross-epoch notice: verify authoritative persisted record on disk.
      void this.#reconcileFromDisk();
    });
  }

  get current(): T {
    return this.#clone(this.#current);
  }

  get epoch(): string {
    return this.#epoch;
  }

  get version(): number {
    return Math.max(0, this.#lastVersion);
  }

  get seq(): number {
    return this.#stateSeq;
  }

  /** Authoritative in-memory snapshot across local writes, reads, cross-tab notices, and epoch transitions. */
  snapshot(): VersionedSnapshot<T> {
    return {
      epoch: this.#epoch,
      version: Math.max(0, this.#lastVersion),
      seq: this.#stateSeq,
      data: this.current,
    };
  }

  #adopt(record: VersionedRecord<T>): void {
    this.#epoch = record.epoch;
    this.#lastVersion = record.version;
    this.#stateSeq++;
    this.#current = this.#clone(record.data);
    this.#onChange?.(this.current, this.#lastVersion, this.#stateSeq);
  }

  #reconcileFromDisk(): Promise<void> {
    this.#reconcileNeeded = true;
    if (this.#reconcileInFlight) return this.#reconcileInFlight;

    const loop = (async () => {
      while (this.#reconcileNeeded) {
        this.#reconcileNeeded = false;
        const startSeq = this.#stateSeq;
        let persisted: VersionedRecord<T> | undefined;
        try {
          persisted = await this.#backend.read(this.folder);
        } catch {
          continue;
        }
        // If another local transition or incoming notice raced while reading disk, loop and re-verify.
        if (this.#reconcileNeeded || this.#stateSeq !== startSeq) {
          this.#reconcileNeeded = true;
          continue;
        }
        if (!persisted) continue;
        if (this.#lastVersion < 0 || persisted.epoch !== this.#epoch) {
          this.#adopt(persisted);
        } else if (persisted.version > this.#lastVersion) {
          this.#adopt(persisted);
        }
      }
    })();

    const run = loop.finally(() => {
      if (this.#reconcileInFlight === run) {
        this.#reconcileInFlight = undefined;
      }
    });
    this.#reconcileInFlight = run;
    return run;
  }

  async loadSafe(): Promise<VersionedLoadResult<T>> {
    const startSeq = this.#stateSeq;
    const startEpoch = this.#epoch;
    try {
      const record = await this.#backend.read(this.folder);
      if (this.#reconcileInFlight) {
        await this.#reconcileInFlight;
        return this.snapshot();
      }
      if (!record && this.#lastVersion > 0 && this.#stateSeq === startSeq) {
        return { ...this.snapshot(), error: this.#readErrorMessage };
      }
      if (!record) {
        if (this.#lastVersion < 0) this.#adopt({ epoch: DEFAULT_EPOCH, version: 0, data: this.#defaultValue() });
        return this.snapshot();
      }
      if (this.#lastVersion < 0) {
        this.#adopt(record);
      } else if (record.epoch === this.#epoch) {
        if (record.version > this.#lastVersion) {
          this.#adopt(record);
        } else if (record.version === this.#lastVersion && this.#lastVersion === 0) {
          this.#current = this.#clone(record.data);
        }
      } else if (this.#stateSeq === startSeq) {
        // No state transition occurred while this read was in flight -> disk authoritatively moved epochs.
        this.#adopt(record);
      } else if (record.epoch !== startEpoch) {
        // A state transition happened during read AND this read saw a third epoch -> verify latest disk.
        await this.#reconcileFromDisk();
      }
      // If this.#stateSeq !== startSeq && record.epoch === startEpoch, this is a delayed pre-transition read -> ignore.
      return this.snapshot();
    } catch {
      return {
        ...this.snapshot(),
        error: this.#readErrorMessage,
      };
    }
  }

  async mutate(
    updater: (current: T) => T,
    options?: { recover?: boolean },
  ): Promise<VersionedSnapshot<T>> {
    let saved!: VersionedRecord<T>;
    let startVersion = 0;
    const operation = this.#writeChain.then(async () => {
      startVersion = Math.max(0, this.#lastVersion);
      const expectedEpoch = this.#lastVersion > 0 ? this.#epoch : undefined;
      try {
        saved = await this.#backend.mutate(this.folder, updater, {
          recover: options?.recover,
          minVersion: startVersion,
          ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
        });
      } catch (error) {
        if (!(error instanceof ValidationError) && !(error instanceof CorruptStoreError)) {
          void this.#reconcileFromDisk();
        }
        throw error;
      }
    });
    this.#pendingWrite = operation;
    this.#writeChain = operation.catch(() => {});
    await operation;

    if (this.#reconcileInFlight) {
      await this.#reconcileInFlight;
    }

    // Refuse stale write completions that finished after another tab recovered to a different epoch
    // or failed to advance past startVersion. If our save genuinely committed (saved.version > startVersion)
    // and was merely overtaken by a newer same-epoch notification (saved.version <= this.#lastVersion),
    // treat the commit as succeeded without downgrading state or broadcasting stale data.
    if (!options?.recover && this.#lastVersion > 0) {
      if (saved.epoch !== this.#epoch) {
        await this.#reconcileFromDisk();
        throw new Error('Stale write after recovery');
      }
      if (!Number.isSafeInteger(saved.version) || saved.version <= startVersion) {
        throw new Error('Write did not advance version');
      }
      if (saved.version <= this.#lastVersion) {
        return this.snapshot();
      }
    }

    if (this.#lastVersion < 0 || saved.epoch !== this.#epoch || saved.version > this.#lastVersion) {
      this.#epoch = saved.epoch;
      this.#lastVersion = saved.version;
      this.#stateSeq++;
      this.#current = this.#clone(saved.data);
    }
    try {
      this.#notifier.post(this.folder, saved);
    } catch {
      // Durable write already committed; isolate notification errors.
    }
    this.#onChange?.(this.current, this.#lastVersion, this.#stateSeq);
    return this.snapshot();
  }

  async flush(): Promise<void> {
    await this.#pendingWrite;
  }

  dispose(): void {
    this.#unsubscribeRemote?.();
    this.#unsubscribeRemote = undefined;
  }
}
