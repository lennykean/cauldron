// Durable disk-generation tracking and pre-mutation invalidation for Suspend and Resume.
//
// Design invariants:
// 1. Never relies on filesystem mtime, in-memory epoch, or in-place rename alone.
// 2. `suspend.epoch` is ALWAYS 64 bytes: two alternating 32-byte CRC32-verified slots carrying a
//    durable 128-bit random `diskId` and monotonic `epoch >= 1` (slot 0 even, slot 1 odd,
//    consecutive epochs, matching `diskId`). Any missing file, partial/truncated length (including
//    a lone 1-slot record), torn/corrupted slot, mismatched `diskId`, or non-consecutive pair
//    returns `absent`/`uncertain` so an older valid slot can NEVER falsely authorize a stale
//    checkpoint after a same-size overwrite.
// 3. Reopening after missing/uncertain `suspend.epoch` establishes a brand-new random `diskId`,
//    so no previous `DiskStamp` can ever match again — even after subsequent failed saves.
// 4. Only the first `goesBack` mutation after capture advances the epoch. If the new epoch cannot
//    be flushed, the mutation must fail too.
// 5. Read-only checks need no open `Machine` and must never create or change a store.

import { isSha256 } from './checkpoint-digest.ts';
import { captureSnapshot, changedStore, fromFolder, fromStores, GENERATION_FILE, type VisitStore } from './disk-snapshot.ts';
import type { SharedRoom } from './shared-room.ts';
import { goesBack } from './store-history.ts';
import type { Stores } from './images/host.ts';
import type { Access, OpenStore, StoreFolder } from './stores.ts';

export { goesBack };

export const EPOCH_FILE = 'suspend.epoch';

const EPOCH_MAGIC = 0x32304553; // 'SE02' little-endian
const DISK_ID_BYTES = 16;
const SLOT_BYTES = 32; // 4 magic + 16 diskId + 8 epoch + 4 crc32
const EPOCH_FILE_BYTES = SLOT_BYTES * 2;
const DISK_ID_HEX = /^[0-9a-f]{32}$/;

const GENERATION_FILE_PATTERN =
  /^suspend-g(\d+)(?:\.(?:mem|json|commit|delta\.(?:data|log)|gone-\d+)|-delta\.(?:data|log)|-gone-\d+)$/;

/** Single shared filename rule for all local Suspend & Resume runtime checkpoint files. */
export const isCheckpointStore = (name: string): boolean =>
  name === EPOCH_FILE || GENERATION_FILE.test(name) || GENERATION_FILE_PATTERN.test(name);

/** Exact relative-path rule for excluding local runtime checkpoints in Save Everything (`machine/suspend*`). */
export const isCheckpointPath = (relativePath: string): boolean => {
  if (!relativePath.startsWith('machine/')) return false;
  return isCheckpointStore(relativePath.slice('machine/'.length));
};

export type EpochRead =
  | { status: 'absent' }
  | { status: 'ok'; diskId: string; epoch: number }
  | { status: 'uncertain'; reason: string };

/** Exact disk state captured at a checkpoint boundary over `goesBack` stores. */
export interface DiskStamp {
  diskId: string;
  epoch: number;
  stores: [name: string, size: number][];
  /** Epoch-only stamps can detect mutations. Only a full snapshot may be published. */
  snapshot?: { generation: number; sha256: string };
}

export type DiskStampCheck =
  | { ok: true; currentDiskId: string; currentEpoch: number }
  | { ok: false; currentDiskId: string | null; currentEpoch: number | null; uncertain?: boolean; reason: string };

export function isValidDiskStamp(value: unknown): value is DiskStamp {
  if (!value || typeof value !== 'object') return false;
  const stamp = value as Partial<DiskStamp>;
  if (typeof stamp.diskId !== 'string' || !DISK_ID_HEX.test(stamp.diskId)) {
    return false;
  }
  if (typeof stamp.epoch !== 'number' || !Number.isSafeInteger(stamp.epoch) || stamp.epoch < 1) {
    return false;
  }
  if (stamp.snapshot !== undefined && (!stamp.snapshot || !Number.isSafeInteger(stamp.snapshot.generation) ||
      stamp.snapshot.generation < 1 || !isSha256(stamp.snapshot.sha256))) return false;
  if (!Array.isArray(stamp.stores)) return false;
  const seen = new Set<string>();
  for (const entry of stamp.stores) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !goesBack(entry[0]) ||
      seen.has(entry[0]) ||
      typeof entry[1] !== 'number' ||
      !Number.isSafeInteger(entry[1]) ||
      entry[1] < 0
    ) {
      return false;
    }
    seen.add(entry[0]);
  }
  return true;
}

// --- CRC32 & hex encoding --------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function generateDiskId(): string {
  const bytes = new Uint8Array(DISK_ID_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  if (!DISK_ID_HEX.test(hex)) throw new RangeError(`invalid diskId: ${hex}`);
  const out = new Uint8Array(DISK_ID_BYTES);
  for (let i = 0; i < DISK_ID_BYTES; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// --- Double-buffered durable `suspend.epoch` (SE02) ------------------------------------------

interface DecodedSlot {
  diskId: string;
  epoch: number;
}

function encodeEpochSlot(diskId: string, epoch: number): Uint8Array {
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new RangeError(`invalid disk epoch: ${epoch}`);
  }
  const idBytes = hexToBytes(diskId);
  const slot = new Uint8Array(SLOT_BYTES);
  const view = new DataView(slot.buffer);
  view.setUint32(0, EPOCH_MAGIC, true);
  slot.set(idBytes, 4);
  view.setBigUint64(20, BigInt(epoch), true);
  view.setUint32(28, crc32(slot.subarray(0, 28)), true);
  return slot;
}

function decodeEpochSlot(slot: Uint8Array): DecodedSlot | null {
  if (slot.byteLength < SLOT_BYTES) return null;
  const view = new DataView(slot.buffer, slot.byteOffset, SLOT_BYTES);
  if (view.getUint32(0, true) !== EPOCH_MAGIC) return null;
  if (view.getUint32(28, true) !== crc32(slot.subarray(0, 28))) return null;
  const value = view.getBigUint64(20, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { diskId: bytesToHex(slot.subarray(4, 20)), epoch: Number(value) };
}

/**
 * Decodes raw bytes of `suspend.epoch`. `null` or empty bytes return `absent`; ANY length other
 * than two full 32-byte slots (64 bytes), any damaged slot, mismatched `diskId`, wrong slot
 * parity, or non-consecutive pair returns `uncertain` so a partial or older valid slot can never
 * falsely authorize a stale checkpoint.
 */
export function decodeEpochBytes(raw: Uint8Array | null): EpochRead {
  if (raw === null || raw.byteLength === 0) return { status: 'absent' };
  const size = raw.byteLength;
  if (size !== EPOCH_FILE_BYTES) {
    return { status: 'uncertain', reason: `unexpected ${EPOCH_FILE} size ${size}` };
  }
  const slot0 = decodeEpochSlot(raw.subarray(0, SLOT_BYTES));
  const slot1 = decodeEpochSlot(raw.subarray(SLOT_BYTES, EPOCH_FILE_BYTES));
  if (slot0 === null || slot1 === null) {
    return {
      status: 'uncertain',
      reason: `${EPOCH_FILE} has a damaged slot (slot0=${slot0?.epoch ?? null}, slot1=${slot1?.epoch ?? null})`,
    };
  }
  if (slot0.diskId !== slot1.diskId) {
    return {
      status: 'uncertain',
      reason: `${EPOCH_FILE} slots have mismatched disk identities`,
    };
  }
  if (slot0.epoch % 2 !== 0 || slot1.epoch % 2 !== 1) {
    return {
      status: 'uncertain',
      reason: `${EPOCH_FILE} slots have invalid parity (${slot0.epoch}, ${slot1.epoch})`,
    };
  }
  if (Math.abs(slot0.epoch - slot1.epoch) !== 1) {
    return {
      status: 'uncertain',
      reason: `${EPOCH_FILE} slots are not consecutive (${slot0.epoch} vs ${slot1.epoch})`,
    };
  }
  const epoch = Math.max(slot0.epoch, slot1.epoch);
  if (epoch < 1) {
    return { status: 'uncertain', reason: `${EPOCH_FILE} epoch ${epoch} is below 1` };
  }
  return { status: 'ok', diskId: slot0.diskId, epoch };
}

/**
 * Reads `suspend.epoch` strictly read-only from `Stores` without opening a `Machine`, creating any
 * store, or requiring `createSyncAccessHandle` (works in MV3 SW, main thread, SharedWorker, Node).
 */
export async function readDurableEpochFromStores(stores: Pick<Stores, 'read'>): Promise<EpochRead> {
  return decodeEpochBytes(await stores.read(EPOCH_FILE));
}

/**
 * Reads `suspend.epoch` strictly read-only from a `StoreFolder` without creating any store.
 * When called from an open worker, pass `openEpochStore` so the store is never opened twice.
 */
export async function readDurableEpoch(
  folder: Pick<StoreFolder, 'list' | 'open'>,
  openEpochStore?: Pick<OpenStore, 'size' | 'read'>,
): Promise<EpochRead> {
  if (openEpochStore) return readEpochFromOpenStore(openEpochStore);
  const names = await folder.list();
  if (!names.includes(EPOCH_FILE)) return { status: 'absent' };
  const store = await folder.open(EPOCH_FILE, 'read');
  try {
    return readEpochFromOpenStore(store);
  } finally {
    store.close();
  }
}

export function readEpochFromOpenStore(store: Pick<OpenStore, 'size' | 'read'>): EpochRead {
  const size = store.size();
  if (size === 0) return { status: 'absent' };
  if (size !== EPOCH_FILE_BYTES) {
    return { status: 'uncertain', reason: `unexpected ${EPOCH_FILE} size ${size}` };
  }
  const raw = new Uint8Array(size);
  const got = store.read(raw, 0);
  if (got !== size) {
    return { status: 'uncertain', reason: `short read of ${EPOCH_FILE}: ${got}/${size}` };
  }
  return decodeEpochBytes(raw);
}

/** Writes a fresh random `diskId` with consecutive slots `(0, 1)` and flushes synchronously. */
function initFreshEpoch(store: OpenStore): { diskId: string; epoch: number } {
  const diskId = generateDiskId();
  store.resize(EPOCH_FILE_BYTES);
  store.write(encodeEpochSlot(diskId, 0), 0);
  store.write(encodeEpochSlot(diskId, 1), SLOT_BYTES);
  store.flush();
  return { diskId, epoch: 1 };
}

export function writeEpochToOpenStore(store: OpenStore, diskId: string, epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new RangeError(`invalid disk epoch: ${epoch}`);
  }
  if (store.size() !== EPOCH_FILE_BYTES) {
    const prev = epoch - 1;
    store.resize(EPOCH_FILE_BYTES);
    store.write(encodeEpochSlot(diskId, prev), (prev % 2) * SLOT_BYTES);
  }
  store.write(encodeEpochSlot(diskId, epoch), (epoch % 2) * SLOT_BYTES);
  store.flush();
}

// --- Pre-mutation disk-generation guard (`StoreFolder` wrapper) ------------------------------

/**
 * Dot-prefixed volumes such as `volume-.host`, images, layers and checkpoint files
 * are outside `goesBack`, so changes to them leave the epoch intact.
 */
export class DiskGenerationGuard implements StoreFolder {
  readonly #folder: StoreFolder;
  #epochStore: OpenStore | null = null;
  #diskId = '';
  #epoch = 0;
  #mutatedSinceCapture = true;
  readonly #openSizes = new Map<string, OpenStore>();
  readonly #existing = new Set<string>();

  static async open(folder: StoreFolder): Promise<DiskGenerationGuard> {
    const guard = new DiskGenerationGuard(folder);
    await guard.#init();
    return guard;
  }

  private constructor(folder: StoreFolder) {
    this.#folder = folder;
  }

  async #init(): Promise<void> {
    this.#epochStore = await this.#folder.open(EPOCH_FILE, 'change');
    try {
      const read = readEpochFromOpenStore(this.#epochStore);
      if (read.status === 'ok') {
        this.#diskId = read.diskId;
        this.#epoch = read.epoch;
        // Arm pre-mutation invalidation immediately so a fresh start that writes without resuming
        // invalidates any existing checkpoint before the first `goesBack` mutation lands on disk.
        this.#mutatedSinceCapture = false;
      } else {
        // Missing, truncated, or damaged epoch: establish a brand-new durable disk identity so no
        // prior checkpoint can ever match this disk again — even across subsequent failed saves.
        const fresh = initFreshEpoch(this.#epochStore);
        this.#diskId = fresh.diskId;
        this.#epoch = fresh.epoch;
        this.#mutatedSinceCapture = true;
      }
      for (const name of await this.#folder.list()) {
        if (goesBack(name)) this.#existing.add(name);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get diskId(): string {
    return this.#diskId;
  }

  get epoch(): number {
    return this.#epoch;
  }

  close(): void {
    this.#epochStore?.close();
    this.#epochStore = null;
  }

  /**
   * Synchronously flushes `epoch + 1` to `suspend.epoch` before the first post-capture mutation
   * to any `goesBack` store. Subsequent mutations until the next capture incur zero extra flushes.
   */
  noteMutation(name: string): void {
    if (!goesBack(name)) return;
    if (this.#mutatedSinceCapture) return;
    if (!this.#epochStore) throw new Error('DiskGenerationGuard is closed');
    const next = this.#epoch + 1;
    writeEpochToOpenStore(this.#epochStore, this.#diskId, next);
    this.#epoch = next;
    this.#mutatedSinceCapture = true;
  }

  /**
   * Captures the current durable `DiskStamp` over all `goesBack` stores. Call only while all
   * `goesBack` writers are quiescent and flushed. Arms pre-mutation invalidation so the very
   * next mutation (even before publication finishes) bumps and flushes `suspend.epoch`.
   */
  async captureStamp(): Promise<DiskStamp> {
    if (!this.#epochStore) throw new Error('DiskGenerationGuard is closed');
    // Capture must never rewrite a good epoch. An interrupted second capture could
    // otherwise invalidate a still-matching predecessor without changing a single file.
    const epoch = readEpochFromOpenStore(this.#epochStore);
    if (epoch.status !== 'ok' || epoch.diskId !== this.#diskId || epoch.epoch !== this.#epoch) {
      throw new Error('Cannot verify the current disk identity');
    }
    const stores = await listGoesBackStores(this.#folder, this.#openSizes);
    this.#mutatedSinceCapture = false;
    return { diskId: this.#diskId, epoch: this.#epoch, stores };
  }

  async captureSnapshot(stores: Stores, generation: number, room?: SharedRoom): Promise<DiskStamp> {
    return captureSnapshot(stores, generation, await this.captureStamp(), fromFolder(this.#folder, this.#openSizes), room);
  }

  /** Verifies a `DiskStamp` from inside the open worker without opening `suspend.epoch` twice. */
  async verifyStamp(expected: DiskStamp, stores?: Stores): Promise<DiskStampCheck> {
    if (!this.#epochStore) throw new Error('DiskGenerationGuard is closed');
    return verifyDiskStamp(this.#folder, expected, this.#openSizes, this.#epochStore, stores);
  }

  // --- StoreFolder delegation with pre-mutation invalidation on all 5 mutation kinds ---------

  open(name: string, access: Access): OpenStore | Promise<OpenStore> {
    if (access === 'change' && goesBack(name) && !this.#existing.has(name)) {
      this.noteMutation(name);
    }
    const opened = this.#folder.open(name, access);
    if (access === 'read' || !goesBack(name)) return opened;
    const track = (store: OpenStore) => {
      this.#existing.add(name);
      return this.#watch(name, store);
    };
    return opened instanceof Promise ? opened.then(track) : track(opened);
  }

  #watch(name: string, store: OpenStore): OpenStore {
    this.#openSizes.set(name, store);
    return {
      ...store,
      write: (from, at) => {
        this.noteMutation(name);
        store.write(from, at);
      },
      resize: (size) => {
        this.noteMutation(name);
        store.resize(size);
      },
      close: () => {
        this.#openSizes.delete(name);
        store.close();
      },
    };
  }

  delete(name: string): void | Promise<void> {
    if (goesBack(name)) this.noteMutation(name);
    const done = this.#folder.delete(name);
    const forget = () => {
      this.#existing.delete(name);
    };
    if (done instanceof Promise) return done.then(forget);
    forget();
  }

  rename(from: string, to: string): void | Promise<void> {
    if (goesBack(from) || goesBack(to)) this.noteMutation(goesBack(from) ? from : to);
    const done = this.#folder.rename(from, to);
    const update = () => {
      this.#existing.delete(from);
      if (goesBack(to)) this.#existing.add(to);
    };
    if (done instanceof Promise) return done.then(update);
    update();
  }

  list(): string[] | Promise<string[]> {
    return this.#folder.list();
  }

  space() {
    return this.#folder.space();
  }

  keepReserve(room: number, isDiskFull: boolean): Promise<boolean> {
    return this.#folder.keepReserve ? this.#folder.keepReserve(room, isDiskFull) : Promise.resolve(true);
  }

  releaseReserve(): Promise<void> {
    return this.#folder.releaseReserve ? this.#folder.releaseReserve() : Promise.resolve();
  }

  saveAgain(): Promise<string[]> {
    return this.#folder.saveAgain ? this.#folder.saveAgain() : Promise.resolve([]);
  }
}

// --- Read-only DiskStamp listing & verification (usable without a running Machine) -----------

const compareStoreNames = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compareDiskStamp(
  epochRead: EpochRead,
  actual: [name: string, size: number][],
  expected: DiskStamp,
): DiskStampCheck {
  if (epochRead.status === 'absent') {
    return {
      ok: false,
      currentDiskId: null,
      currentEpoch: null,
      uncertain: true,
      reason: `missing ${EPOCH_FILE}; disk identity is uncertain (captured epoch ${expected.epoch})`,
    };
  }
  if (epochRead.status === 'uncertain') {
    return {
      ok: false,
      currentDiskId: null,
      currentEpoch: null,
      uncertain: true,
      reason: `uncertain disk identity: ${epochRead.reason}`,
    };
  }
  const { diskId: currentDiskId, epoch: currentEpoch } = epochRead;
  if (currentDiskId !== expected.diskId) {
    return {
      ok: false,
      currentDiskId,
      currentEpoch,
      reason: `disk identity changed after checkpoint (${currentDiskId} != captured ${expected.diskId})`,
    };
  }
  if (currentEpoch !== expected.epoch) {
    return {
      ok: false,
      currentDiskId,
      currentEpoch,
      reason: `disk changed after checkpoint (epoch ${currentEpoch} != captured ${expected.epoch})`,
    };
  }
  const expectedSorted = [...expected.stores].sort(([a], [b]) => compareStoreNames(a, b));
  if (actual.length !== expectedSorted.length) {
    return {
      ok: false,
      currentDiskId,
      currentEpoch,
      reason: `store set changed after checkpoint (${actual.length} stores vs captured ${expectedSorted.length})`,
    };
  }
  for (let i = 0; i < actual.length; i++) {
    const [actualName, actualSize] = actual[i]!;
    const [expName, expSize] = expectedSorted[i]!;
    if (actualName !== expName || actualSize !== expSize) {
      return {
        ok: false,
        currentDiskId,
        currentEpoch,
        reason: `store ${actualName} (${actualSize} B) differs from captured ${expName} (${expSize} B)`,
      };
    }
  }
  return { ok: true, currentDiskId, currentEpoch };
}

/**
 * Lists all `goesBack` stores and their byte sizes strictly read-only via `Stores` (zero
 * `Machine`, zero `createSyncAccessHandle`, zero store creation).
 */
export async function listGoesBackStoresFromStores(
  stores: Pick<Stores, 'names' | 'blob'>,
): Promise<[name: string, size: number][]> {
  const names = (await stores.names()).filter(goesBack).sort(compareStoreNames);
  const result: [name: string, size: number][] = [];
  for (const name of names) {
    const blob = await stores.blob(name);
    result.push([name, blob.size]);
  }
  return result;
}

/**
 * Verifies a captured `DiskStamp` strictly read-only via `Stores` without opening a `Machine`,
 * creating any store, or requiring `createSyncAccessHandle`.
 */
export async function verifyDiskStampFromStores(
  stores: Pick<Stores, 'names' | 'read' | 'blob'>,
  expected: DiskStamp,
): Promise<DiskStampCheck> {
  const epochRead = await readDurableEpochFromStores(stores);
  if (epochRead.status !== 'ok' || epochRead.diskId !== expected.diskId || epochRead.epoch !== expected.epoch) {
    return compareDiskStamp(epochRead, [], expected);
  }
  const actual = await listGoesBackStoresFromStores(stores);
  return verifyContents(compareDiskStamp(epochRead, actual, expected), expected, fromStores(stores), stores);
}

async function verifyContents(
  check: DiskStampCheck, expected: DiskStamp, visit: VisitStore, stores?: Pick<Stores, 'read'>,
): Promise<DiskStampCheck> {
  if (!check.ok || !expected.snapshot) return check;
  const { currentDiskId, currentEpoch } = check;
  if (!stores) {
    return { ok: false, currentDiskId, currentEpoch, uncertain: true, reason: 'Checkpoint storage is unavailable' };
  }
  const changed = await changedStore(stores, expected, visit);
  return changed
    ? { ok: false, currentDiskId, currentEpoch, reason: `Store ${changed} changed after checkpoint` }
    : check;
}

export async function listGoesBackStores(
  folder: Pick<StoreFolder, 'list' | 'open'>,
  openStores?: ReadonlyMap<string, OpenStore>,
): Promise<[name: string, size: number][]> {
  const names = (await folder.list()).filter(goesBack).sort(compareStoreNames);
  const result: [name: string, size: number][] = [];
  for (const name of names) {
    const open = openStores?.get(name);
    if (open) {
      result.push([name, open.size()]);
      continue;
    }
    const store = await folder.open(name, 'read');
    try {
      result.push([name, store.size()]);
    } finally {
      store.close();
    }
  }
  return result;
}

/**
 * Verifies a captured `DiskStamp` strictly read-only via `StoreFolder` without opening a `Machine`
 * or creating any store. Any missing, partial, or damaged `suspend.epoch` returns
 * `{ ok: false, uncertain: true }`.
 */
export async function verifyDiskStamp(
  folder: Pick<StoreFolder, 'list' | 'open'>,
  expected: DiskStamp,
  openStores?: ReadonlyMap<string, OpenStore>,
  openEpochStore?: Pick<OpenStore, 'size' | 'read'>,
  stores?: Pick<Stores, 'read'>,
): Promise<DiskStampCheck> {
  const epochRead = await readDurableEpoch(folder, openEpochStore);
  if (epochRead.status !== 'ok' || epochRead.diskId !== expected.diskId || epochRead.epoch !== expected.epoch) {
    return compareDiskStamp(epochRead, [], expected);
  }
  const actual = await listGoesBackStores(folder, openStores);
  return verifyContents(compareDiskStamp(epochRead, actual, expected), expected, fromFolder(folder, openStores), stores);
}
