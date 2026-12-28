// A checkpoint keeps each changed block once. An older block stays under its original
// name for as long as any verified generation references it. Live files never move.
import { sha256Hex } from './checkpoint-digest.ts';
import type { DiskStamp } from './disk-generation.ts';
import type { Stores } from './images/host.ts';
import { GrowingFile, type SharedRoom } from './shared-room.ts';
import type { OpenStore, StoreFolder } from './stores.ts';

const BLOCK = 1 << 20;
export const GENERATION_FILE = /^suspend-g([1-9]\d*)\.(?:commit|json|mem|disk|recovery|block-[0-9a-f]{64})$/;
export const RECOVERY_FILE = /^suspend-g([1-9]\d*)\.recovery$/;
export const BLOCK_FILE = /^suspend-g([1-9]\d*)\.block-([0-9a-f]{64})$/;
export const diskFile = (generation: number): string => `suspend-g${generation}.disk`;

/** A missing or invalid block is distinct from an I/O failure of unknown duration. */
export class InvalidSnapshot extends Error {}

type Entry = [name: string, size: number, blocks: string[]];

interface Index {
  generation: number;
  diskId: string;
  epoch: number;
  stores: Entry[];
}

type Reader = (at: number, length: number) => Promise<Uint8Array>;
export type VisitStore = (name: string, visit: (read: Reader) => Promise<void>) => Promise<void>;

/** Reuse open handles. OPFS cannot open a file for reading with a writer attached. */
export function fromFolder(folder: Pick<StoreFolder, 'open'>, opened?: ReadonlyMap<string, OpenStore>): VisitStore {
  return async (name, visit) => {
    const current = opened?.get(name);
    const store = current ?? await folder.open(name, 'read');
    try {
      await visit(async (at, length) => {
        const bytes = new Uint8Array(length);
        if (store.read(bytes, at) !== length) throw new Error(`Short checkpoint read of ${name}`);
        return bytes;
      });
    } finally {
      if (!current) store.close();
    }
  };
}

export function fromStores(stores: Pick<Stores, 'blob'>): VisitStore {
  return async (name, visit) => {
    const file = await stores.blob(name);
    await visit(async (at, length) => new Uint8Array(await file.slice(at, at + length).arrayBuffer()));
  };
}

async function validBlock(stores: Stores, name: string, length: number): Promise<boolean> {
  const file = await stores.blob(name);
  if (file.size !== length) return false;
  return await sha256Hex(new Uint8Array(await file.arrayBuffer())) === BLOCK_FILE.exec(name)![2];
}

/** The disk worker holds all writers until the complete index is on disk. */
export async function captureSnapshot(
  stores: Stores, generation: number, stamp: DiskStamp, visit: VisitStore, room?: SharedRoom,
): Promise<DiskStamp> {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Invalid checkpoint generation');
  const existing = new Map<string, string>();
  for (const name of await stores.names()) {
    const match = GENERATION_FILE.exec(name);
    if (match && Number(match[1]) >= generation) throw new Error(`Checkpoint generation ${generation} already exists`);
    const block = BLOCK_FILE.exec(name);
    if (block) existing.set(block[2], name);
  }

  const added = new Map<string, GrowingFile>();
  const write = async (name: string, bytes: Uint8Array) => {
    const growth = new GrowingFile(room);
    if (!growth.take(bytes.length)) throw new Error('Insufficient disk space for checkpoint');
    added.set(name, growth);
    await stores.write(name, bytes);
  };
  const index: Index = { generation, diskId: stamp.diskId, epoch: stamp.epoch, stores: [] };
  const checked = new Map<string, string>();
  try {
    for (const [name, size] of stamp.stores) {
      const blocks: string[] = [];
      await visit(name, async (read) => {
        for (let at = 0; at < size; at += BLOCK) {
          const bytes = await read(at, Math.min(BLOCK, size - at));
          const digest = await sha256Hex(bytes);
          let block = checked.get(digest);
          if (!block) {
            block = existing.get(digest);
            // An interrupted save can leave a partial block. Never repair one in place.
            if (!block || !await validBlock(stores, block, bytes.length)) {
              block = `suspend-g${generation}.block-${digest}`;
              await write(block, bytes);
              if (!await validBlock(stores, block, bytes.length)) throw new InvalidSnapshot(`Invalid disk block ${block}`);
            }
            checked.set(digest, block);
          }
          blocks.push(block);
        }
      });
      index.stores.push([name, size, blocks]);
    }
    const bytes = new TextEncoder().encode(JSON.stringify(index));
    const disk = { ...stamp, snapshot: { generation, sha256: await sha256Hex(bytes) } };
    await write(diskFile(generation), bytes);
    await readIndex(stores, disk);
    return disk;
  } catch (error) {
    // No committed generation can reference a new block yet.
    const errors: unknown[] = [error];
    for (const [name, growth] of added) {
      try {
        await stores.delete(name);
        growth.drop();
      } catch (failure) {
        errors.push(failure);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Disk snapshot and staging cleanup failed');
    throw error;
  }
}

async function readIndex(stores: Pick<Stores, 'read'>, stamp: DiskStamp): Promise<Entry[]> {
  const ref = stamp.snapshot;
  if (!ref) throw new InvalidSnapshot('Checkpoint has no disk snapshot');
  const bytes = await stores.read(diskFile(ref.generation));
  if (!bytes || await sha256Hex(bytes) !== ref.sha256) throw new InvalidSnapshot('Missing or damaged disk snapshot');
  let index: Index;
  try {
    index = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new InvalidSnapshot('Invalid disk snapshot');
  }
  if (index?.generation !== ref.generation || index.diskId !== stamp.diskId || index.epoch !== stamp.epoch ||
      !Array.isArray(index.stores) || index.stores.length !== stamp.stores.length) {
    throw new InvalidSnapshot('Checkpoint disk snapshot does not match its stamp');
  }
  for (const [i, entry] of index.stores.entries()) {
    const [name, size] = stamp.stores[i];
    if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== name || entry[1] !== size ||
        !Array.isArray(entry[2]) || entry[2].length !== Math.ceil(size / BLOCK)) {
      throw new InvalidSnapshot(`Invalid checkpoint store ${name}`);
    }
    for (const block of entry[2]) {
      const match = typeof block === 'string' && BLOCK_FILE.exec(block);
      if (!match || Number(match[1]) > ref.generation) throw new InvalidSnapshot(`Invalid block reference in ${name}`);
    }
  }
  return index.stores;
}

/** Retention only needs the bound index. Do not copy or rehash a recovery disk on every save. */
export async function retainedBlocks(stores: Stores, disk: DiskStamp): Promise<string[]> {
  return (await readIndex(stores, disk)).flatMap(([, , blocks]) => blocks);
}

/** Returns the complete set of files to protect from cleanup, including shared blocks. */
export async function verifySnapshot(stores: Stores, disk: DiskStamp): Promise<Set<string>> {
  const files = new Map<string, number>();
  const names = new Set(await stores.names());
  for (const [, size, blocks] of await readIndex(stores, disk)) {
    for (const [i, block] of blocks.entries()) {
      const length = Math.min(BLOCK, size - i * BLOCK);
      if (files.get(block) === length) continue;
      if (!names.has(block) || !await validBlock(stores, block, length)) {
        throw new InvalidSnapshot(`Invalid disk block ${block}`);
      }
      files.set(block, length);
    }
  }
  return new Set(files.keys());
}

/** Detects same-length changes even if a writer outside the disk worker missed the epoch. */
export async function changedStore(stores: Pick<Stores, 'read'>, disk: DiskStamp, visit: VisitStore): Promise<string | null> {
  for (const [name, size, blocks] of await readIndex(stores, disk)) {
    let changed = false;
    await visit(name, async (read) => {
      for (const [i, block] of blocks.entries()) {
        const at = i * BLOCK;
        const bytes = await read(at, Math.min(BLOCK, size - at));
        if (await sha256Hex(bytes) !== BLOCK_FILE.exec(block)![2]) {
          changed = true;
          break;
        }
      }
    });
    if (changed) return name;
  }
  return null;
}
