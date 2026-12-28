// The disk worker writes an immutable block index while all stores are still frozen.
// A generation becomes visible only after its disk, memory and engine data have been
// read back and verified. Keep every predecessor until its replacement is durable.

import { host } from '#images-host';
import {
  type BlobRef,
  type BuildIdentity,
  buildMatches,
  CHECKPOINT_FORMAT_VERSION,
  type CheckpointCommit,
  type CheckpointData,
  CheckpointError,
  type CheckpointManifest,
  type CheckpointProbe,
  COMMIT_FILE,
  commitFile,
  decodeValue,
  DEFAULT_CHUNK_SIZE,
  digestChunkList,
  type DiskStamp,
  diskStampsEqual,
  encodeValue,
  GENERATION_FILE,
  isMissingFileError,
  isNonNegativeInt,
  isSha256,
  isValidBuild,
  isValidDiskStamp,
  isValidSegmentRef,
  type LoadedCheckpoint,
  manifestFile,
  payloadFile,
  PayloadWriter,
  type SegmentRef,
  sha256Hex,
  streamVerifiedPayload,
} from './checkpoint-format.ts';
import type { SavedContainers } from './containers.ts';
import { type DiskStampCheck, verifyDiskStampFromStores } from './disk-generation.ts';
import { BLOCK_FILE, diskFile, InvalidSnapshot, RECOVERY_FILE, retainedBlocks, verifySnapshot } from './disk-snapshot.ts';
import type { Folder, Stores } from './images/host.ts';
import type { MemoryImage } from './messages.ts';
import type { SavedProcess, SavedShared } from './pool.ts';
import { giveBack, GrowingFile, type SharedRoom } from './shared-room.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STORES_KEY = Symbol.for('cauldron.stores.key');
const stringLocks = new Map<string, Promise<unknown>>();
const objectLocks = new WeakMap<object, Promise<unknown>>();

function lockKeyOf(stores: Stores, explicit?: string | object): string | object {
  if (explicit !== undefined) return explicit;
  const attached = (stores as unknown as Record<symbol, string | object | undefined>)[STORES_KEY];
  return attached ?? stores;
}

/**
 * Serializes same-realm write and cleanup calls sharing a `Stores` handle or explicit key.
 * Cross-view and cross-worker exclusion in the browser is owned by the single-engine lifecycle
 * lock (`navigator.locks` in `editor/web/engine.ts` / offscreen host), not this helper map.
 */
function serializeFolderOp<T>(stores: Stores, lockKey: string | object | undefined, act: () => Promise<T>): Promise<T> {
  const key = lockKeyOf(stores, lockKey);
  if (typeof key === 'string') {
    const previous = stringLocks.get(key) ?? Promise.resolve();
    const next = previous.then(act, act);
    const tail = next.then(() => {}, () => {});
    stringLocks.set(key, tail);
    void tail.then(() => {
      if (stringLocks.get(key) === tail) stringLocks.delete(key);
    });
    return next;
  }
  const previous = objectLocks.get(key) ?? Promise.resolve();
  const next = previous.then(act, act);
  objectLocks.set(key, next.catch(() => {}));
  return next;
}

export interface WrittenCheckpoint {
  generation: number;
  savedAt: number;
  size: number;
  /** Set if obsolete prior generations could not be listed or deleted after the new generation committed. */
  cleanupError?: string;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function parseCommit(raw: Uint8Array, expectedGeneration: number): CheckpointCommit {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(raw));
  } catch {
    throw new CheckpointError('damaged', `Checkpoint commit record g${expectedGeneration} is not valid JSON`);
  }
  const commit = parsed as Partial<CheckpointCommit>;
  if (!commit || typeof commit !== 'object') throw new CheckpointError('damaged', 'Invalid checkpoint commit');
  if (commit.formatVersion !== CHECKPOINT_FORMAT_VERSION) {
    throw new CheckpointError('incompatible', `Unsupported checkpoint format version ${String(commit.formatVersion)}`, { uncertain: true });
  }
  if (commit.generation !== expectedGeneration || typeof commit.savedAt !== 'number' || !Number.isFinite(commit.savedAt)) {
    throw new CheckpointError('damaged', `Checkpoint commit record g${expectedGeneration} has invalid metadata`);
  }
  if (!isValidBuild(commit.build) || !isValidDiskStamp(commit.disk) ||
      commit.disk.snapshot?.generation !== expectedGeneration || !isSha256(commit.manifestSha256)) {
    throw new CheckpointError('damaged', `Checkpoint commit record g${expectedGeneration} failed schema check`);
  }
  return commit as CheckpointCommit;
}

async function readFileStrict(stores: Stores, name: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    return await stores.read(name);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw new CheckpointError('damaged', `Cannot read ${name}: ${(error as Error).message}`, { uncertain: true });
  }
}

async function readValidatedManifest(stores: Stores, commit: CheckpointCommit): Promise<CheckpointManifest> {
  const raw = await readFileStrict(stores, manifestFile(commit.generation));
  if (!raw) throw new CheckpointError('damaged', `Checkpoint manifest g${commit.generation} is missing`);
  if ((await sha256Hex(raw)) !== commit.manifestSha256) {
    throw new CheckpointError('damaged', `Checkpoint manifest g${commit.generation} digest does not match commit record`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(raw));
  } catch {
    throw new CheckpointError('damaged', `Checkpoint manifest g${commit.generation} is not valid JSON`);
  }
  const m = parsed as Partial<CheckpointManifest>;
  if (!m || typeof m !== 'object') throw new CheckpointError('damaged', 'Invalid checkpoint manifest');
  if (m.formatVersion !== CHECKPOINT_FORMAT_VERSION) {
    throw new CheckpointError('incompatible', `Unsupported checkpoint format version ${String(m.formatVersion)}`, { uncertain: true });
  }
  if (m.generation !== commit.generation || m.savedAt !== commit.savedAt) {
    throw new CheckpointError('damaged', 'Checkpoint manifest disagrees with commit metadata');
  }
  if (!isValidBuild(m.build) || !buildMatches(commit.build, m.build).ok || !buildMatches(m.build, commit.build).ok) {
    throw new CheckpointError('damaged', 'Checkpoint manifest build identity disagrees with commit');
  }
  if (!isValidDiskStamp(m.disk) || !diskStampsEqual(commit.disk, m.disk).ok) {
    throw new CheckpointError('damaged', 'Checkpoint manifest disk stamp disagrees with commit');
  }
  if (!isNonNegativeInt(m.chunkSize) || m.chunkSize <= 0 || m.chunkSize > DEFAULT_CHUNK_SIZE || !isNonNegativeInt(m.payloadSize)) {
    throw new CheckpointError('damaged', 'Checkpoint manifest has invalid chunk or payload size');
  }
  const payloadSize = m.payloadSize;
  const expectedChunks = payloadSize === 0 ? 0 : Math.ceil(payloadSize / m.chunkSize);
  if (!Array.isArray(m.chunkDigests) || m.chunkDigests.length !== expectedChunks || !m.chunkDigests.every(isSha256)) {
    throw new CheckpointError('damaged', 'Checkpoint manifest has invalid chunk digests');
  }
  if ((await digestChunkList(m.chunkDigests)) !== m.payloadSha256) {
    throw new CheckpointError('damaged', 'Checkpoint manifest payload digest does not match chunk list');
  }
  if (!isValidSegmentRef(m.kernel, payloadSize)) throw new CheckpointError('damaged', 'Invalid kernel segment');
  if (!Array.isArray(m.processes) || !m.processes.every((p) => isValidSegmentRef(p, payloadSize) && typeof p.container === 'number' && typeof p.memory === 'number')) {
    throw new CheckpointError('damaged', 'Invalid process segments');
  }
  if (!Array.isArray(m.shared) || !m.shared.every((s) => isValidSegmentRef(s, payloadSize) && typeof s.container === 'number')) {
    throw new CheckpointError('damaged', 'Invalid shared segments');
  }
  if (m.engine !== null && (!m.engine || !isNonNegativeInt(m.engine.offset) || !isNonNegativeInt(m.engine.length) || m.engine.offset + m.engine.length > payloadSize)) {
    throw new CheckpointError('damaged', 'Invalid engine blob reference');
  }
  if (!Array.isArray(m.parts) || !Array.isArray(m.lost) || typeof m.cpuTime !== 'number') {
    throw new CheckpointError('damaged', 'Checkpoint manifest is missing required fields');
  }
  requireCompleteState(m.build, m.lost, m.engine?.length);
  return m as CheckpointManifest;
}

function requireCompleteState(build: BuildIdentity, lost: number[], engineBytes?: number): void {
  if (lost.length) throw new CheckpointError('damaged', 'Checkpoint cannot preserve all running programs');
  if ((build.engineFormatVersion !== undefined || build.engine !== undefined) && !engineBytes) {
    throw new CheckpointError('damaged', 'Checkpoint engine state is missing');
  }
}

async function verifiedBlocks(stores: Stores, disk: DiskStamp): Promise<Set<string>> {
  try {
    return await verifySnapshot(stores, disk);
  } catch (error) {
    const uncertain = !(error instanceof InvalidSnapshot) && !isMissingFileError(error);
    throw new CheckpointError('damaged', `Cannot verify checkpoint disk: ${(error as Error).message}`, { uncertain });
  }
}

interface FoundGeneration {
  commit: CheckpointCommit;
  manifest: CheckpointManifest;
  blocks: Set<string>;
  /** Higher generations whose files were cleanly read and proven incomplete (safe to reclaim). */
  incompleteGenerations: number[];
}

/**
 * Finds the highest structurally complete committed generation.
 * - Falls back past a definitively incomplete newer generation (interrupted mid-publish).
 * - NEVER falls back past a transient read/I/O error or unsupported newer format (`uncertain: true`).
 */
async function findLatestComplete(
  stores: Stores,
  options: { verifyPayload?: boolean; expectedGeneration?: number } = {},
): Promise<FoundGeneration | null> {
  let names: string[];
  try {
    names = await stores.names();
  } catch (error) {
    throw new CheckpointError('damaged', `Cannot list checkpoint folder: ${(error as Error).message}`, { uncertain: true });
  }
  const generations = names
    .map((name) => COMMIT_FILE.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .filter((gen) => Number.isSafeInteger(gen) && gen > 0)
    .sort((a, b) => b - a);

  if (options.expectedGeneration !== undefined) {
    if (!generations.includes(options.expectedGeneration)) {
      throw new CheckpointError('damaged', `Expected checkpoint generation ${options.expectedGeneration} was not found`);
    }
    const found = await verifyGeneration(stores, options.expectedGeneration, options.verifyPayload ?? false);
    return { ...found, incompleteGenerations: [] };
  }
  if (generations.length === 0) {
    const hasOrphan = names.some((name) => GENERATION_FILE.test(name));
    if (hasOrphan) throw new CheckpointError('damaged', 'Found only incomplete checkpoint files with no committed generation');
    return null;
  }

  let latestError: CheckpointError | null = null;
  const incompleteGenerations: number[] = [];
  for (const gen of generations) {
    try {
      const found = await verifyGeneration(stores, gen, options.verifyPayload ?? false);
      return { ...found, incompleteGenerations };
    } catch (error) {
      const typed = error instanceof CheckpointError ? error : new CheckpointError('damaged', (error as Error).message, { uncertain: true });
      if (typed.uncertain || typed.status === 'incompatible') throw typed;
      incompleteGenerations.push(gen);
      latestError ??= typed;
    }
  }
  throw latestError ?? new CheckpointError('damaged', 'No complete checkpoint generation found');
}

async function verifyGeneration(
  stores: Stores,
  generation: number,
  verifyPayload: boolean,
  expectedCommit?: Uint8Array,
): Promise<Omit<FoundGeneration, 'incompleteGenerations'>> {
  const raw = await readFileStrict(stores, commitFile(generation));
  if (!raw) throw new CheckpointError('damaged', `Checkpoint commit record g${generation} is missing`);
  if (expectedCommit && !bytesEqual(raw, expectedCommit)) {
    throw new CheckpointError('damaged', `Checkpoint commit record g${generation} changed`);
  }
  const commit = parseCommit(raw, generation);
  const manifest = await readValidatedManifest(stores, commit);
  let blob: Blob;
  try {
    blob = await stores.blob(payloadFile(generation));
  } catch (error) {
    if (isMissingFileError(error)) throw new CheckpointError('damaged', `Checkpoint payload g${generation} is missing`);
    throw new CheckpointError('damaged', `Cannot stat checkpoint payload g${generation}: ${(error as Error).message}`, { uncertain: true });
  }
  if (blob.size !== manifest.payloadSize) {
    throw new CheckpointError('damaged', `Checkpoint payload g${generation} size mismatch (${blob.size} vs ${manifest.payloadSize})`);
  }
  if (verifyPayload) await streamVerifiedPayload(stores, manifest, () => {});
  const blocks = await verifiedBlocks(stores, commit.disk);
  return { commit, manifest, blocks };
}

async function checkDiskStamp(
  stores: Stores,
  expected: DiskStamp,
  override?: DiskStamp,
  verifyDisk?: (expected: DiskStamp) => Promise<DiskStampCheck>,
): Promise<{ ok: true } | { ok: false; status: 'disk-newer' | 'damaged'; reason: string }> {
  if (override) {
    const match = diskStampsEqual(expected, override);
    if (!match.ok) return { ok: false, status: 'disk-newer', reason: match.reason! };
  }
  try {
    const check = verifyDisk ? await verifyDisk(expected) : await verifyDiskStampFromStores(stores, expected);
    if (check.ok) return { ok: true };
    return { ok: false, status: check.uncertain ? 'damaged' : 'disk-newer', reason: check.reason };
  } catch (error) {
    return { ok: false, status: 'damaged', reason: (error as Error).message };
  }
}

/** Allocates the next strictly-monotonic generation number above all existing checkpoint files. */
export async function nextCheckpointGeneration(stores: Stores): Promise<number> {
  let names: string[];
  try {
    names = await stores.names();
  } catch (error) {
    throw new CheckpointError('damaged', `Cannot list checkpoint folder: ${(error as Error).message}`, { uncertain: true });
  }
  let highest = 0;
  for (const name of names) {
    const match = GENERATION_FILE.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  if (!Number.isSafeInteger(highest + 1)) throw new Error('Checkpoint generation limit reached');
  return highest + 1;
}

async function removeFile(stores: Stores, name: string, room?: SharedRoom): Promise<void> {
  const bytes = room ? (await stores.blob(name)).size : 0;
  await stores.delete(name);
  if (room) giveBack(room, bytes);
}

/** Only an unpublished attempt can discard its own blocks. A later writer may reuse them. */
async function discardUnlocked(stores: Stores, generation: number, room?: SharedRoom): Promise<boolean> {
  const names = await stores.names();
  if (names.includes(commitFile(generation)) || names.some((name) => Number(RECOVERY_FILE.exec(name)?.[1]) === generation)) {
    return false;
  }
  const disposable: string[] = [];
  for (const name of names) {
    const match = GENERATION_FILE.exec(name);
    if (!match) continue;
    if (Number(match[1]) > generation) return false;
    if (Number(match[1]) === generation) disposable.push(name);
  }
  for (const name of disposable) {
    // The memory writer can have reserved more than it managed to write. It
    // returns those reservations itself once all its files are gone.
    const disk = name === diskFile(generation) || BLOCK_FILE.test(name);
    await removeFile(stores, name, disk ? room : undefined);
  }
  return true;
}

export function discardStagedDisk(stores: Stores, generation: number, room?: SharedRoom): Promise<void> {
  return serializeFolderOp(stores, undefined, async () => {
    await discardUnlocked(stores, generation, room);
  });
}

export function writeCheckpoint(
  stores: Stores,
  data: CheckpointData,
  options: { generation?: number; chunkSize?: number; lockKey?: string | object; room?: SharedRoom } = {},
): Promise<WrittenCheckpoint> {
  return serializeFolderOp(stores, options.lockKey, async () => {
    if (!isValidDiskStamp(data.disk) || !data.disk.snapshot) {
      throw new Error('Checkpoint requires a frozen disk snapshot');
    }
    const generation = options.generation ?? data.disk.snapshot.generation;
    if (data.disk.snapshot.generation !== generation) throw new Error('Checkpoint disk generation mismatch');
    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const memName = payloadFile(generation);
    const jsonName = manifestFile(generation);
    const cmtName = commitFile(generation);
    for (const name of await stores.names()) {
      const match = GENERATION_FILE.exec(name);
      if (!match) continue;
      const existing = Number(match[1]);
      if (existing > generation || (existing === generation && name !== diskFile(generation) && !BLOCK_FILE.test(name))) {
        throw new Error(`Checkpoint generation ${generation} collides with ${name}`);
      }
    }

    const reservations = new Map<string, GrowingFile>();
    const reserve = (name: string, size: number) => {
      let file = reservations.get(name);
      if (!file) reservations.set(name, (file = new GrowingFile(options.room)));
      if (!file.take(size)) throw new Error('Insufficient disk space for checkpoint');
    };
    let writer: PayloadWriter | null = null;
    let wroteCommit = false;
    let settled: { bytes: Uint8Array; size: number } | undefined;
    let published = false;
    try {
      requireCompleteState(data.build, data.lost, data.engine?.byteLength);
      if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > DEFAULT_CHUNK_SIZE) {
        throw new Error('Invalid checkpoint chunk size');
      }
      const file = await stores.create(memName);
      writer = new PayloadWriter({
        append(bytes) {
          reserve(memName, bytes.length);
          file.append(bytes);
        },
        flush: () => file.flush(),
        close: () => file.close(),
      }, chunkSize);
      const kernel = await writer.appendImage(data.kernel);
      const processes: CheckpointManifest['processes'] = [];
      for (const process of data.processes) {
        processes.push({ container: process.container, memory: process.memory, ...(await writer.appendImage(process.image)) });
      }
      const shared: CheckpointManifest['shared'] = [];
      for (const entry of data.shared) {
        shared.push({ container: entry.container, ...(await writer.appendImage(entry.image)) });
      }
      const engine = data.engine ? await writer.append(data.engine) : null;
      const containers = await encodeValue(data.containers, writer);
      const parts = (await encodeValue(data.parts, writer)) as unknown[];
      const { payloadSize, chunkDigests, payloadSha256 } = await writer.finish();
      writer = null;

      const manifest: CheckpointManifest = {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        generation,
        savedAt: data.savedAt,
        build: data.build,
        disk: data.disk,
        cpuTime: data.cpuTime,
        lost: [...data.lost],
        chunkSize,
        payloadSize,
        chunkDigests,
        payloadSha256,
        kernel,
        processes,
        shared,
        engine,
        containers,
        parts,
      };
      const manifestBytes = encoder.encode(JSON.stringify(manifest));
      const manifestSha256 = await sha256Hex(manifestBytes);
      reserve(jsonName, manifestBytes.length);
      await stores.write(jsonName, manifestBytes);

      const commit: CheckpointCommit = {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        generation,
        savedAt: data.savedAt,
        build: data.build,
        disk: data.disk,
        manifestSha256,
      };

      // The browser can persist a file's contents before persisting its name.
      await stores.settle?.();
      const verifiedManifest = await readValidatedManifest(stores, commit);
      const blob = await stores.blob(memName);
      if (blob.size !== verifiedManifest.payloadSize) {
        throw new CheckpointError('damaged', `Staged payload ${memName} size mismatch (${blob.size} vs ${verifiedManifest.payloadSize})`);
      }
      await streamVerifiedPayload(stores, verifiedManifest, () => {});
      await verifiedBlocks(stores, verifiedManifest.disk);

      const commitBytes = encoder.encode(JSON.stringify(commit));
      reserve(cmtName, commitBytes.length);
      wroteCommit = true;
      await stores.write(cmtName, commitBytes);
      await stores.settle?.();
      settled = { bytes: commitBytes, size: payloadSize + manifestBytes.length };

      // Confirm exact commit bytes are readable from storage before marking published or retiring predecessors.
      const commitRaw = await readFileStrict(stores, cmtName);
      if (!commitRaw || !bytesEqual(commitRaw, commitBytes)) {
        throw new CheckpointError('damaged', `Committed record ${cmtName} could not be verified after write`);
      }
      parseCommit(commitRaw, generation);
      published = true;

      const cleanup = await cleanupUnlocked(stores, generation, options.room);
      return {
        generation,
        savedAt: data.savedAt,
        size: settled.size,
        ...(cleanup.errors.length > 0 && { cleanupError: cleanup.errors.join('; ') }),
      };
    } catch (error) {
      if (!published) {
        try {
          writer?.close();
          if (wroteCommit) {
            await stores.delete(cmtName);
            settled = undefined;
            await stores.settle?.();
          }
          if (await discardUnlocked(stores, generation, options.room)) {
            for (const file of reservations.values()) file.drop();
          }
        } catch (cleanupError) {
          const message = `${(error as Error).message}. Checkpoint cleanup failed: ${(cleanupError as Error).message}`;
          // Only a failed readback with a failed rollback can still be a successful
          // save. Visible bytes alone cannot confirm a flush or a durable name.
          if (settled) {
            try {
              await verifyGeneration(stores, generation, true, settled.bytes);
              return { generation, savedAt: data.savedAt, size: settled.size, cleanupError: message };
            } catch (verification) {
              throw new AggregateError([error, cleanupError, verification], `${message}. Verification failed: ${(verification as Error).message}`);
            }
          }
          throw new AggregateError([error, cleanupError], message);
        }
      }
      throw error;
    }
  });
}

/** Retire older records only after verifying the generation which replaces them. */
export function cleanupObsoleteGenerations(
  stores: Stores,
  keepGeneration?: number,
  options: { lockKey?: string | object } = {},
): Promise<{ removed: string[]; errors: string[] }> {
  return serializeFolderOp(stores, options.lockKey, () => cleanupUnlocked(stores, keepGeneration));
}

async function cleanupUnlocked(
  stores: Stores,
  keepGeneration?: number,
  room?: SharedRoom,
): Promise<{ removed: string[]; errors: string[] }> {
  const removed: string[] = [];
  const errors: string[] = [];
  let blocks: Set<string>;
  const obsolete: string[] = [];
  const commits: string[] = [];
  try {
    const latest = await findLatestComplete(stores, { verifyPayload: true, expectedGeneration: keepGeneration });
    if (!latest) return { removed, errors };
    const keep = latest.commit.generation;
    blocks = latest.blocks;
    const names = await stores.names();
    const retained = new Set([keep]);
    // The files-only fallback pins a complete generation in place. Its index can
    // point to blocks first written several generations before the marker.
    for (const name of names) {
      const match = RECOVERY_FILE.exec(name);
      if (!match) continue;
      const generation = Number(match[1]);
      if (retained.has(generation)) continue;
      const raw = await readFileStrict(stores, commitFile(generation));
      if (!raw) throw new Error(`Missing recovery record for generation ${generation}`);
      const commit = parseCommit(raw, generation);
      for (const block of await retainedBlocks(stores, commit.disk)) blocks.add(block);
      retained.add(generation);
    }
    for (const name of names) {
      const match = GENERATION_FILE.exec(name);
      if (!match) continue;
      const generation = Number(match[1]);
      if (retained.has(generation)) continue;
      // A concurrent stage or a newer commit might still need any of the old blocks.
      if (generation > keep && !latest.incompleteGenerations.includes(generation)) return { removed, errors };
      if (COMMIT_FILE.test(name)) {
        const raw = await readFileStrict(stores, name);
        if (!raw) throw new Error(`Checkpoint ${name} disappeared during cleanup`);
        try {
          parseCommit(raw, generation);
        } catch (error) {
          // Unknown formats may refer to names that this build does not understand.
          if (!(error instanceof CheckpointError) || error.uncertain) throw error;
        }
        commits.push(name);
      } else if (!blocks.has(name)) {
        obsolete.push(name);
      }
    }
    // Keep every sibling and shared block if even one commit removal is uncertain.
    for (const name of commits) {
      await removeFile(stores, name, room);
      removed.push(name);
    }
    if (commits.length) await stores.settle?.();
  } catch (error) {
    errors.push(`Refused checkpoint cleanup: ${(error as Error).message}`);
    return { removed, errors };
  }
  for (const name of obsolete) {
    try {
      await removeFile(stores, name, room);
      removed.push(name);
    } catch (error) {
      errors.push(`${name}: ${(error as Error).message}`);
    }
  }
  return { removed, errors };
}

/** Pure read-only pre-start probe. Safe without WASM or a live Machine, and never creates stores. */
export async function probeCheckpointStores(
  stores: Stores,
  options: {
    build?: BuildIdentity;
    disk?: DiskStamp;
    verifyDisk?: (expected: DiskStamp) => Promise<DiskStampCheck>;
    verifyPayload?: boolean;
  } = {},
): Promise<CheckpointProbe> {
  let latest: FoundGeneration | null;
  try {
    latest = await findLatestComplete(stores, { verifyPayload: options.verifyPayload ?? true });
  } catch (error) {
    if (error instanceof CheckpointError && error.status === 'incompatible') {
      return { status: 'incompatible', generation: 0, savedAt: 0, reason: error.message };
    }
    return { status: 'damaged', reason: (error as Error).message };
  }
  if (!latest) return { status: 'none' };
  const { commit } = latest;

  if (options.build) {
    const match = buildMatches(commit.build, options.build);
    if (!match.ok) return { status: 'incompatible', generation: commit.generation, savedAt: commit.savedAt, reason: match.reason! };
  }
  const diskCheck = await checkDiskStamp(stores, commit.disk, options.disk, options.verifyDisk);
  if (!diskCheck.ok) {
    if (diskCheck.status === 'damaged') return { status: 'damaged', reason: diskCheck.reason };
    return { status: 'disk-newer', generation: commit.generation, savedAt: commit.savedAt, reason: diskCheck.reason };
  }
  return { status: 'ready', generation: commit.generation, savedAt: commit.savedAt, build: commit.build, disk: commit.disk };
}

export function probeCheckpoint(
  folder: Folder,
  options: { build?: BuildIdentity; disk?: DiskStamp; verifyPayload?: boolean } = {},
): Promise<CheckpointProbe> {
  return probeCheckpointStores(host.openStores(folder), options);
}

interface TargetSlice {
  offset: number;
  length: number;
  target: Uint8Array;
}

/**
 * Verifies commit record, build identity, durable disk stamp, manifest digest, and EVERY payload
 * chunk SHA-256 before returning decoded memory images and state.
 */
export async function loadCheckpoint(
  stores: Stores,
  options: {
    build?: BuildIdentity;
    disk?: DiskStamp;
    verifyDisk?: (expected: DiskStamp) => Promise<DiskStampCheck>;
    expectedGeneration?: number;
  } = {},
): Promise<LoadedCheckpoint> {
  const latest = await findLatestComplete(stores, {
    verifyPayload: true,
    expectedGeneration: options.expectedGeneration,
  });
  if (!latest) throw new CheckpointError('none', 'No committed checkpoint exists');
  const { commit, manifest } = latest;

  if (options.build) {
    const match = buildMatches(commit.build, options.build);
    if (!match.ok) {
      throw new CheckpointError('incompatible', match.reason!, {
        generation: commit.generation,
        savedAt: commit.savedAt,
      });
    }
  }
  const diskCheck = await checkDiskStamp(stores, commit.disk, options.disk, options.verifyDisk);
  if (!diskCheck.ok) {
    throw new CheckpointError(diskCheck.status, diskCheck.reason, {
      generation: commit.generation,
      savedAt: commit.savedAt,
    });
  }

  const targets: TargetSlice[] = [];
  const allocateImage = (ref: SegmentRef): MemoryImage => {
    const parts = new Uint32Array(ref.partsLength / 4);
    const contents = new SharedArrayBuffer(ref.dataLength);
    if (ref.partsLength > 0) targets.push({ offset: ref.partsOffset, length: ref.partsLength, target: new Uint8Array(parts.buffer) });
    if (ref.dataLength > 0) targets.push({ offset: ref.dataOffset, length: ref.dataLength, target: new Uint8Array(contents) });
    return { size: ref.size, parts, contents };
  };

  const kernel = allocateImage(manifest.kernel);
  const processes: SavedProcess[] = manifest.processes.map((entry) => ({
    container: entry.container,
    memory: entry.memory,
    image: allocateImage(entry),
  }));
  const shared: SavedShared[] = manifest.shared.map((entry) => ({
    container: entry.container,
    image: allocateImage(entry),
  }));
  const engine = manifest.engine ? new Uint8Array(manifest.engine.length) : null;
  if (manifest.engine && engine && manifest.engine.length > 0) {
    targets.push({ offset: manifest.engine.offset, length: manifest.engine.length, target: engine });
  }

  const blobs = new Map<string, Uint8Array>();
  const reserveBlob = (ref: BlobRef): Uint8Array => {
    if (ref.offset + ref.length > manifest.payloadSize) {
      throw new CheckpointError('damaged', 'Binary blob reference exceeds payload size');
    }
    const key = `${ref.offset}:${ref.length}`;
    let out = blobs.get(key);
    if (!out) {
      out = new Uint8Array(ref.length);
      blobs.set(key, out);
      if (ref.length > 0) targets.push({ offset: ref.offset, length: ref.length, target: out });
    }
    return out;
  };
  const containers = decodeValue(manifest.containers, reserveBlob) as SavedContainers;
  const parts = decodeValue(manifest.parts, reserveBlob) as unknown[];

  targets.sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  await streamVerifiedPayload(stores, manifest, (chunkOffset, chunk) => {
    const chunkEnd = chunkOffset + chunk.length;
    while (cursor < targets.length && targets[cursor]!.offset + targets[cursor]!.length <= chunkOffset) cursor++;
    for (let i = cursor; i < targets.length; i++) {
      const slice = targets[i]!;
      if (slice.offset >= chunkEnd) break;
      const copyStart = Math.max(slice.offset, chunkOffset);
      const copyEnd = Math.min(slice.offset + slice.length, chunkEnd);
      if (copyEnd > copyStart) {
        slice.target.set(chunk.subarray(copyStart - chunkOffset, copyEnd - chunkOffset), copyStart - slice.offset);
      }
    }
  });

  return {
    generation: manifest.generation,
    savedAt: manifest.savedAt,
    build: manifest.build,
    disk: manifest.disk,
    cpuTime: manifest.cpuTime,
    lost: manifest.lost,
    kernel,
    processes,
    shared,
    containers,
    parts,
    engine,
  };
}
