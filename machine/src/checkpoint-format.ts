// Checkpoint binary format, build/ABI fingerprinting, lossless value codec, and chunked
// payload streaming. Disk-epoch encoding, `DiskStamp`, and store visibility (`goesBack`,
// `isCheckpointStore`, `isCheckpointPath`) are imported solely from `disk-generation.ts`.

import { isSha256, sha256Hex } from './checkpoint-digest.ts';
import type { SavedContainers } from './containers.ts';
import {
  type DiskStamp,
  type DiskStampCheck,
  EPOCH_FILE,
  type EpochRead,
  goesBack,
  isCheckpointPath,
  isCheckpointStore,
  isValidDiskStamp,
} from './disk-generation.ts';
import type { Stores } from './images/host.ts';
import { EMULATORS } from './kernel.ts';
import type { MemoryImage } from './messages.ts';
import type { Platform } from './platform.ts';
import type { SavedProcess, SavedShared } from './pool.ts';
import type { BuildIdentity, CheckpointFailureStatus, CheckpointProbe } from './types.ts';

export type { BuildIdentity, CheckpointFailureStatus, CheckpointProbe };

export {
  type DiskStamp,
  type DiskStampCheck,
  EPOCH_FILE,
  type EpochRead,
  goesBack,
  isCheckpointPath,
  isCheckpointStore,
  isValidDiskStamp,
};

export { isSha256, sha256Hex };

export const CHECKPOINT_FORMAT_VERSION = 2;
export const DEFAULT_CHUNK_SIZE = 4 << 20;

const encoder = new TextEncoder();

export const manifestFile = (generation: number): string => `suspend-g${generation}.json`;
export const payloadFile = (generation: number): string => `suspend-g${generation}.mem`;
export const commitFile = (generation: number): string => `suspend-g${generation}.commit`;

export const COMMIT_FILE = /^suspend-g(\d+)\.commit$/;
export { GENERATION_FILE } from './disk-snapshot.ts';

export interface SegmentRef {
  size: number;
  partsOffset: number;
  partsLength: number;
  dataOffset: number;
  dataLength: number;
}

export interface BlobRef {
  offset: number;
  length: number;
}

export interface CheckpointCommit {
  formatVersion: typeof CHECKPOINT_FORMAT_VERSION;
  generation: number;
  savedAt: number;
  build: BuildIdentity;
  disk: DiskStamp;
  manifestSha256: string;
}

export interface CheckpointManifest {
  formatVersion: typeof CHECKPOINT_FORMAT_VERSION;
  generation: number;
  savedAt: number;
  build: BuildIdentity;
  disk: DiskStamp;
  cpuTime: number;
  lost: number[];
  chunkSize: number;
  payloadSize: number;
  chunkDigests: string[];
  payloadSha256: string;
  kernel: SegmentRef;
  processes: (SegmentRef & { container: number; memory: number })[];
  shared: (SegmentRef & { container: number })[];
  engine: BlobRef | null;
  containers: unknown;
  parts: unknown[];
}

export interface CheckpointData {
  savedAt: number;
  build: BuildIdentity;
  disk: DiskStamp;
  cpuTime: number;
  lost: number[];
  kernel: MemoryImage;
  processes: SavedProcess[];
  shared: SavedShared[];
  containers: SavedContainers;
  parts: unknown[];
  engine?: Uint8Array | null;
}

export interface LoadedCheckpoint {
  generation: number;
  savedAt: number;
  build: BuildIdentity;
  disk: DiskStamp;
  cpuTime: number;
  lost: number[];
  kernel: MemoryImage;
  processes: SavedProcess[];
  shared: SavedShared[];
  containers: SavedContainers;
  parts: unknown[];
  engine: Uint8Array | null;
}

export class CheckpointError extends Error {
  readonly status: CheckpointFailureStatus;
  /** Alias matching `RuntimeError.kind` so `core/crates/web` maps typed refusals directly. */
  readonly kind: CheckpointFailureStatus;
  readonly generation?: number;
  readonly savedAt?: number;
  /** True when the failure came from an unreadable store or unsupported newer format (never erase prior saves). */
  readonly uncertain: boolean;

  constructor(
    status: CheckpointFailureStatus,
    message: string,
    options: { uncertain?: boolean; generation?: number; savedAt?: number } = {},
  ) {
    super(message);
    this.name = 'CheckpointError';
    this.status = status;
    this.kind = status;
    this.uncertain = options.uncertain ?? false;
    if (options.generation !== undefined) this.generation = options.generation;
    if (options.savedAt !== undefined) this.savedAt = options.savedAt;
  }
}

export const isMissingFileError = (error: unknown): boolean => {
  const { code, name } = (error ?? {}) as { code?: string; name?: string };
  return code === 'ENOENT' || name === 'NotFoundError';
};

export const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const digestChunkList = (digests: readonly string[]): Promise<string> =>
  sha256Hex(encoder.encode(digests.join('\n')));

/** Computes cryptographic digests of the loaded kernel and emulator wasm builds. */
export async function computeBuildIdentity(
  platform: Platform,
  base: string,
  hasEmulators: boolean,
  options: { engineFormatVersion?: number; engine?: string } = {},
): Promise<BuildIdentity> {
  const kernel = await sha256Hex(await platform.read(platform.wasmFile('babayaga', base)));
  const emulators: Record<string, string> = {};
  if (hasEmulators) {
    const entries = await Promise.all(EMULATORS.map(async ({ file }) =>
      [file, await sha256Hex(await platform.read(platform.wasmFile(file, base)))] as const));
    for (const [file, digest] of entries) emulators[file] = digest;
  }
  return {
    kernel,
    emulators,
    ...(options.engineFormatVersion !== undefined && { engineFormatVersion: options.engineFormatVersion }),
    ...(options.engine !== undefined && { engine: options.engine }),
  };
}

export function buildMatches(saved: BuildIdentity, actual: BuildIdentity): { ok: boolean; reason?: string } {
  if (saved.kernel !== actual.kernel) {
    return { ok: false, reason: 'Checkpoint kernel build does not match this Cauldron build' };
  }
  const savedKeys = Object.keys(saved.emulators).sort();
  const actualKeys = Object.keys(actual.emulators).sort();
  if (savedKeys.length !== actualKeys.length || savedKeys.some((key, i) => key !== actualKeys[i])) {
    return { ok: false, reason: 'Checkpoint emulator set does not match this Cauldron build' };
  }
  for (const key of savedKeys) {
    if (saved.emulators[key] !== actual.emulators[key]) {
      return { ok: false, reason: `Checkpoint emulator ${key} does not match this Cauldron build` };
    }
  }
  if (actual.engineFormatVersion !== undefined && saved.engineFormatVersion !== actual.engineFormatVersion) {
    return { ok: false, reason: 'Checkpoint engine format version does not match this Cauldron build' };
  }
  if (actual.engine !== undefined && saved.engine !== actual.engine) {
    return { ok: false, reason: 'Checkpoint engine version does not match this Cauldron build' };
  }
  return { ok: true };
}

/** Exact equality comparison between two validated `DiskStamp` objects (order-independent over store names). */
export function diskStampsEqual(a: DiskStamp, b: DiskStamp): { ok: boolean; reason?: string } {
  if (a.diskId !== b.diskId || a.epoch !== b.epoch) {
    return { ok: false, reason: `Disk state changed after checkpoint (epoch ${b.epoch} vs ${a.epoch})` };
  }
  if (a.snapshot?.generation !== b.snapshot?.generation || a.snapshot?.sha256 !== b.snapshot?.sha256) {
    return { ok: false, reason: 'Checkpoint disk snapshot changed' };
  }
  if (a.stores.length !== b.stores.length) {
    return { ok: false, reason: `Disk stores changed after checkpoint (${b.stores.length} stores vs ${a.stores.length})` };
  }
  const sortedA = [...a.stores].sort(([x], [y]) => x.localeCompare(y));
  const sortedB = [...b.stores].sort(([x], [y]) => x.localeCompare(y));
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i]![0] !== sortedB[i]![0] || sortedA[i]![1] !== sortedB[i]![1]) {
      return { ok: false, reason: `Disk store ${sortedB[i]![0]} changed after checkpoint` };
    }
  }
  return { ok: true };
}

export function isValidBuild(build: unknown): build is BuildIdentity {
  if (!build || typeof build !== 'object') return false;
  const { kernel, emulators, engineFormatVersion, engine } = build as Partial<BuildIdentity>;
  if (!isSha256(kernel)) return false;
  if (engineFormatVersion !== undefined && (!isNonNegativeInt(engineFormatVersion) || engineFormatVersion <= 0)) return false;
  if (engine !== undefined && typeof engine !== 'string') return false;
  if (!emulators || typeof emulators !== 'object' || Array.isArray(emulators)) return false;
  return Object.values(emulators).every(isSha256);
}

export function isValidSegmentRef(ref: unknown, payloadSize: number): ref is SegmentRef {
  if (!ref || typeof ref !== 'object') return false;
  const { size, partsOffset, partsLength, dataOffset, dataLength } = ref as Partial<SegmentRef>;
  return isNonNegativeInt(size)
    && isNonNegativeInt(partsOffset) && isNonNegativeInt(partsLength) && partsLength % 4 === 0 && partsOffset + partsLength <= payloadSize
    && isNonNegativeInt(dataOffset) && isNonNegativeInt(dataLength) && dataOffset + dataLength <= payloadSize;
}

/** Streams binary slices into a `.mem` store using one reusable ArrayBuffer chunk. */
export class PayloadWriter {
  readonly #store: Awaited<ReturnType<Stores['create']>>;
  readonly #chunkSize: number;
  readonly #buffer: Uint8Array<ArrayBuffer>;
  readonly #digests: string[] = [];
  #filled = 0;
  #offset = 0;
  #closed = false;

  constructor(store: Awaited<ReturnType<Stores['create']>>, chunkSize: number) {
    this.#store = store;
    this.#chunkSize = chunkSize;
    this.#buffer = new Uint8Array(chunkSize);
  }

  async append(bytes: Uint8Array): Promise<BlobRef> {
    const start = this.#offset;
    for (let at = 0; at < bytes.length; ) {
      const take = Math.min(this.#chunkSize - this.#filled, bytes.length - at);
      this.#buffer.set(bytes.subarray(at, at + take), this.#filled);
      this.#filled += take;
      this.#offset += take;
      at += take;
      if (this.#filled === this.#chunkSize) await this.#flushChunk();
    }
    return { offset: start, length: bytes.length };
  }

  async appendImage(image: MemoryImage): Promise<SegmentRef> {
    const partsRef = await this.append(new Uint8Array(image.parts.buffer, image.parts.byteOffset, image.parts.byteLength));
    const dataRef = await this.append(new Uint8Array(image.contents));
    return {
      size: image.size,
      partsOffset: partsRef.offset,
      partsLength: partsRef.length,
      dataOffset: dataRef.offset,
      dataLength: dataRef.length,
    };
  }

  async finish(): Promise<{ payloadSize: number; chunkDigests: string[]; payloadSha256: string }> {
    if (this.#filled > 0) await this.#flushChunk();
    this.#store.flush();
    this.close();
    return { payloadSize: this.#offset, chunkDigests: this.#digests, payloadSha256: await digestChunkList(this.#digests) };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#store.close();
  }

  async #flushChunk(): Promise<void> {
    const view = this.#buffer.subarray(0, this.#filled);
    this.#store.append(view);
    this.#digests.push(await sha256Hex(view));
    this.#filled = 0;
  }
}

/** Lossless value encoder for `SavedContainers` / `Part.save()` (preserves Map, Set, Uint8Array). */
export async function encodeValue(value: unknown, blobs: PayloadWriter): Promise<unknown> {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return { $t: 'bytes', ...(await blobs.append(value)) };
  if (value instanceof Map) {
    const entries: [unknown, unknown][] = [];
    for (const [k, v] of value) entries.push([await encodeValue(k, blobs), await encodeValue(v, blobs)]);
    return { $t: 'map', entries };
  }
  if (value instanceof Set) {
    const values: unknown[] = [];
    for (const v of value) values.push(await encodeValue(v, blobs));
    return { $t: 'set', values };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await encodeValue(item, blobs));
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = await encodeValue(v, blobs);
  }
  return '$t' in out ? { $t: 'obj', value: out } : out;
}

export function decodeValue(value: unknown, readBlob: (ref: BlobRef) => Uint8Array): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => decodeValue(item, readBlob));
  const obj = value as Record<string, unknown>;
  if (obj.$t === 'bytes') {
    const { offset, length } = obj as unknown as BlobRef;
    if (!isNonNegativeInt(offset) || !isNonNegativeInt(length)) throw new CheckpointError('damaged', 'Invalid binary blob reference');
    return readBlob({ offset, length });
  }
  if (obj.$t === 'map') {
    if (!Array.isArray(obj.entries)) throw new CheckpointError('damaged', 'Invalid Map encoding');
    return new Map(obj.entries.map(([k, v]: [unknown, unknown]) => [decodeValue(k, readBlob), decodeValue(v, readBlob)]));
  }
  if (obj.$t === 'set') {
    if (!Array.isArray(obj.values)) throw new CheckpointError('damaged', 'Invalid Set encoding');
    return new Set(obj.values.map((v) => decodeValue(v, readBlob)));
  }
  if (obj.$t === 'obj') {
    if (!obj.value || typeof obj.value !== 'object' || Array.isArray(obj.value)) throw new CheckpointError('damaged', 'Invalid escaped object');
    return decodeObject(obj.value as Record<string, unknown>, readBlob);
  }
  return decodeObject(obj, readBlob);
}

function decodeObject(obj: Record<string, unknown>, readBlob: (ref: BlobRef) => Uint8Array): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = decodeValue(v, readBlob);
  return out;
}

/** Streams and cryptographically verifies every chunk of a generation payload file. */
export async function streamVerifiedPayload(
  stores: Stores,
  manifest: CheckpointManifest,
  onChunk: (offset: number, bytes: Uint8Array) => void,
): Promise<void> {
  const memName = payloadFile(manifest.generation);
  let stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  try {
    stream = await stores.stream(memName);
  } catch (error) {
    if (isMissingFileError(error)) throw new CheckpointError('damaged', `Checkpoint payload ${memName} is missing`);
    throw new CheckpointError('damaged', `Cannot read checkpoint payload ${memName}: ${(error as Error).message}`, { uncertain: true });
  }
  const reader = stream.getReader();
  const buffer = new Uint8Array(manifest.chunkSize);
  let filled = 0;
  let chunkIndex = 0;
  let totalRead = 0;
  const verifyAndEmit = async () => {
    const view = buffer.subarray(0, filled);
    const expected = manifest.chunkDigests[chunkIndex];
    if (!expected) throw new CheckpointError('damaged', 'Checkpoint payload is longer than manifest');
    if ((await sha256Hex(view)) !== expected) {
      throw new CheckpointError('damaged', `Checkpoint payload chunk ${chunkIndex} failed integrity check`);
    }
    onChunk(chunkIndex * manifest.chunkSize, view);
    chunkIndex++;
    filled = 0;
  };
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>;
      try {
        next = await reader.read();
      } catch (error) {
        throw new CheckpointError('damaged', `Error reading checkpoint payload ${memName}: ${(error as Error).message}`, { uncertain: true });
      }
      if (next.done) break;
      const { value } = next;
      for (let at = 0; at < value.length; ) {
        const take = Math.min(manifest.chunkSize - filled, value.length - at);
        buffer.set(value.subarray(at, at + take), filled);
        filled += take;
        totalRead += take;
        at += take;
        if (totalRead > manifest.payloadSize) throw new CheckpointError('damaged', 'Checkpoint payload is longer than manifest');
        if (filled === manifest.chunkSize) await verifyAndEmit();
      }
    }
    if (filled > 0) await verifyAndEmit();
    if (totalRead !== manifest.payloadSize || chunkIndex !== manifest.chunkDigests.length) {
      throw new CheckpointError('damaged', `Checkpoint payload is truncated (${totalRead} vs ${manifest.payloadSize})`);
    }
  } finally {
    reader.releaseLock();
  }
}
