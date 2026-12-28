import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CorruptStoreError,
  createOpfsVersionedBackend,
  formatStorageSaveError,
  ValidationError,
  VersionedStoreCore,
  type VersionedBackend,
  type VersionedNotifier,
  type VersionedRecord,
} from '../web/opfs-versioned-store.ts';

interface SampleData {
  flag: boolean;
  items: string[];
}

type Failure = 'open' | 'write' | 'close' | 'after-close';

function fakeRawOpfsDirectory(initialFiles: Record<string, string | Uint8Array> = {}, failure?: Failure) {
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([k, v]) => [k, v instanceof Uint8Array ? new Uint8Array(v) : new TextEncoder().encode(v)]),
  );
  const fail = (step: Failure) => {
    if (step !== failure) return;
    failure = undefined;
    throw new DOMException('Full', 'QuotaExceededError');
  };
  const dir = {
    async removeEntry(name: string) {
      files.delete(name);
    },
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!opts?.create) throw new DOMException('Not found', 'NotFoundError');
        files.set(name, new Uint8Array());
      }
      return {
        async getFile() {
          const bytes = files.get(name) ?? new Uint8Array();
          return {
            size: bytes.length,
            arrayBuffer: async () => bytes.slice().buffer,
            text: async () => new TextDecoder('utf-8').decode(bytes),
          };
        },
        async createWritable() {
          fail('open');
          let buf = new Uint8Array();
          return {
            async write(chunk: unknown) {
              fail('write');
              const part = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
              const merged = new Uint8Array(buf.length + part.length);
              merged.set(buf, 0);
              merged.set(part, buf.length);
              buf = merged;
            },
            async close() {
              fail('close');
              files.set(name, buf);
              fail('after-close');
            },
            async abort() {},
          };
        },
      };
    },
  };
  return { dir, files };
}

async function withFakeOpfs<T>(
  initialFiles: Record<string, string | Uint8Array>,
  fn: (files: Map<string, Uint8Array>) => Promise<T>,
  failure?: Failure,
): Promise<T> {
  const { dir, files } = fakeRawOpfsDirectory(initialFiles, failure);
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { getDirectory: async () => dir } },
  });
  try {
    return await fn(files);
  } finally {
    if (prevDescriptor) Object.defineProperty(globalThis, 'navigator', prevDescriptor);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

function strictParseSample(raw: unknown): SampleData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SyntaxError('Expected object');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.flag !== 'boolean') throw new SyntaxError('Missing or invalid flag');
  if (!Array.isArray(obj.items) || obj.items.some((x) => typeof x !== 'string')) {
    throw new SyntaxError('Missing or invalid items');
  }
  return { flag: obj.flag, items: [...(obj.items as string[])] };
}

function makeSampleBackend() {
  return createOpfsVersionedBackend<SampleData>({
    filePrefix: 'sample.',
    lockPrefix: 'sample-lock',
    defaultValue: () => ({ flag: false, items: [] }),
    normalize: (raw) => strictParseSample(raw),
    parseStored: strictParseSample,
    clone: (v) => ({ flag: v.flag, items: [...v.items] }),
    corruptMessage: 'Sample unreadable.',
  });
}

test('refused ordinary edit leaves original intact with no .corrupt; explicit recoveries preserve exact raw bytes without overwriting prior backups', async () => {
  const rawBad1 = new Uint8Array([0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64, 0x31]); // invalid UTF-8 + "{bad1"
  await withFakeOpfs({ 'sample.cauldron.json': rawBad1 }, async (files) => {
    const backend = makeSampleBackend();

    await assert.rejects(() => backend.read('cauldron'), SyntaxError);
    await assert.rejects(
      () => backend.mutate('cauldron', (cur) => ({ ...cur, flag: false })),
      (err: unknown) => err instanceof CorruptStoreError && err.message === 'Sample unreadable.',
    );
    assert.equal(files.has('sample.cauldron.corrupt'), false, 'refused ordinary edit must not write .corrupt');
    assert.deepEqual(files.get('sample.cauldron.json'), rawBad1, 'original bytes remain untouched on refusal');

    const recovered1 = await backend.mutate('cauldron', (cur) => ({ ...cur, flag: true }), { recover: true, minVersion: 4 });
    assert.equal(recovered1.version, 5);
    assert.deepEqual(files.get('sample.cauldron.corrupt'), rawBad1, 'first explicit recovery retains exact raw bytes');

    // Second corruption incident must preserve first .corrupt untouched and store second raw bytes in .corrupt.2.
    const rawBad2 = new Uint8Array([0x80, 0x81, 0x7b, 0x62, 0x61, 0x64, 0x32]);
    files.set('sample.cauldron.json', rawBad2);
    const recovered2 = await backend.mutate('cauldron', (cur) => ({ ...cur, flag: false }), { recover: true, minVersion: 5 });
    assert.equal(recovered2.version, 6);
    assert.notEqual(recovered2.epoch, recovered1.epoch);
    assert.deepEqual(files.get('sample.cauldron.corrupt'), rawBad1, 'first backup must never be overwritten');
    assert.deepEqual(files.get('sample.cauldron.corrupt.2'), rawBad2, 'second backup retains exact raw bytes');
  });
});

test('truncated empty/whitespace existing files and missing envelope/payload fields are rejected as unreadable', async () => {
  const badFiles: Array<string | Uint8Array> = [
    '',
    '   \n\t  ',
    '{}',
    JSON.stringify({ epoch: 'e0', version: 0, flag: true, items: [] }),
    JSON.stringify({ epoch: 'e0', version: -1, flag: true, items: [] }),
    JSON.stringify({ version: 1, flag: true, items: [] }),
    JSON.stringify({ epoch: '', version: 1, flag: true, items: [] }),
    JSON.stringify({ epoch: 'e0', version: 1, flag: true }),
    JSON.stringify({ epoch: 'e0', version: 1, items: [] }),
    JSON.stringify({ epoch: 'e0', version: 2, flag: true, items: { corrupted: 'keep' } }),
  ];

  for (const rawMalformed of badFiles) {
    await withFakeOpfs({ 'sample.cauldron.json': rawMalformed }, async (files) => {
      const backend = makeSampleBackend();
      const expectedBytes = new TextEncoder().encode(String(rawMalformed));

      await assert.rejects(() => backend.read('cauldron'), SyntaxError);
      await assert.rejects(() => backend.mutate('cauldron', (cur) => ({ ...cur, flag: false })), CorruptStoreError);
      assert.equal(files.has('sample.cauldron.corrupt'), false);
      assert.deepEqual(files.get('sample.cauldron.json'), expectedBytes);
    });
  }
});

test('version arithmetic refuses overflow at MAX_SAFE_INTEGER and refuses stale expectedEpoch writes', async () => {
  const atMax = JSON.stringify({ epoch: 'epoch-0', version: Number.MAX_SAFE_INTEGER, flag: true, items: [] });
  await withFakeOpfs({ 'sample.cauldron.json': atMax }, async (files) => {
    const backend = makeSampleBackend();
    await assert.rejects(() => backend.mutate('cauldron', (cur) => cur), /Version cannot safely advance/);
    assert.equal(new TextDecoder().decode(files.get('sample.cauldron.json')), atMax);
  });

  const recoveredOnDisk = JSON.stringify({ epoch: 'epoch-1', version: 1, flag: false, items: [] });
  await withFakeOpfs({ 'sample.cauldron.json': recoveredOnDisk }, async (files) => {
    const backend = makeSampleBackend();
    await assert.rejects(
      () => backend.mutate('cauldron', (cur) => ({ ...cur, flag: true }), { expectedEpoch: 'epoch-0', minVersion: 3 }),
      /Stale epoch/,
    );
    assert.equal(new TextDecoder().decode(files.get('sample.cauldron.json')), recoveredOnDisk);
  });
});

test('formatStorageSaveError maps quota, validation, corrupt, and unexpected errors cleanly', () => {
  assert.equal(formatStorageSaveError(new DOMException('Quota exceeded', 'QuotaExceededError')), 'Storage full.');
  assert.equal(formatStorageSaveError(new Error('internal stack')), 'Save failed.');
  assert.equal(formatStorageSaveError(new RangeError('Invalid array length')), 'Save failed.');
  assert.equal(formatStorageSaveError(new ValidationError('Command required.')), 'Command required.');
  assert.equal(formatStorageSaveError(new CorruptStoreError('Agent preferences unreadable.')), 'Agent preferences unreadable.');
});

test('fresh subscriber with no record yet ignores stale old-epoch v4 broadcast and reconciles recovered epoch-1 v1 from disk', async () => {
  const disk: VersionedRecord<SampleData> = { epoch: 'epoch-1', version: 1, data: { flag: false, items: [] } };
  const listeners = new Set<(folder: string, record: VersionedRecord<SampleData>) => void>();
  const notifier: VersionedNotifier<SampleData> = {
    post(folder, record) {
      for (const l of listeners) l(folder, structuredClone(record));
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };

  const fresh = new VersionedStoreCore<SampleData>({
    folder: 'cauldron',
    backend: {
      read: async () => structuredClone(disk),
      mutate: async () => structuredClone(disk),
    },
    notifier,
    defaultValue: () => ({ flag: true, items: [] }),
    clone: (v) => ({ flag: v.flag, items: [...v.items] }),
    readErrorMessage: 'Sample unreadable.',
  });

  notifier.post('cauldron', { epoch: 'epoch-0', version: 4, data: { flag: true, items: ['stale'] } });
  await new Promise((r) => setTimeout(r, 25));

  const snap = fresh.snapshot();
  assert.equal(snap.epoch, 'epoch-1');
  assert.equal(snap.version, 1);
  assert.equal(snap.data.flag, false);
  fresh.dispose();
});

test('old write completing after another tab recovered to epoch-1 v1 is refused and never reverts state to epoch-0 v4', async () => {
  let disk: VersionedRecord<SampleData> = { epoch: 'epoch-0', version: 3, data: { flag: true, items: ['old'] } };
  let releaseOldWrite!: () => void;
  let holdFirstWrite = true;
  const listeners = new Set<(folder: string, record: VersionedRecord<SampleData>) => void>();
  const notifier: VersionedNotifier<SampleData> = {
    post(folder, record) {
      for (const l of listeners) l(folder, structuredClone(record));
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const backend: VersionedBackend<SampleData> = {
    read: async () => structuredClone(disk),
    async mutate(_folder, updater) {
      if (holdFirstWrite) {
        holdFirstWrite = false;
        const staleResult: VersionedRecord<SampleData> = {
          epoch: 'epoch-0',
          version: 4,
          data: updater(structuredClone(disk.data)),
        };
        await new Promise<void>((resolve) => {
          releaseOldWrite = resolve;
        });
        return staleResult;
      }
      disk = { epoch: 'epoch-1', version: 1, data: updater({ flag: false, items: [] }) };
      return structuredClone(disk);
    },
  };

  const makeStore = () =>
    new VersionedStoreCore<SampleData>({
      folder: 'cauldron',
      backend,
      notifier,
      defaultValue: () => ({ flag: false, items: [] }),
      clone: (v) => ({ flag: v.flag, items: [...v.items] }),
      readErrorMessage: 'Sample unreadable.',
    });

  const tabA = makeStore();
  const tabC = makeStore();

  await tabA.loadSafe(); // epoch-0 v3
  const oldWritePromise = tabA.mutate(() => ({ flag: true, items: ['old-write'] }));
  await new Promise((r) => setTimeout(r, 10));

  await tabC.mutate(() => ({ flag: false, items: [] }), { recover: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tabA.snapshot().epoch, 'epoch-1');
  assert.equal(tabA.snapshot().version, 1);

  releaseOldWrite();
  await assert.rejects(() => oldWritePromise, /Stale write after recovery/);
  assert.equal(tabA.snapshot().epoch, 'epoch-1');
  assert.equal(tabA.snapshot().version, 1);
  assert.equal(tabA.snapshot().data.flag, false);

  tabA.dispose();
  tabC.dispose();
});

test('already-committed same-epoch save overtaken by newer same-epoch notification succeeds without failure or stale downgrade', async () => {
  let disk: VersionedRecord<SampleData> = { epoch: 'epoch-0', version: 1, data: { flag: true, items: [] } };
  let releaseTabACommit!: () => void;
  let calls = 0;
  const postedVersions: number[] = [];
  const listeners = new Set<(folder: string, record: VersionedRecord<SampleData>) => void>();
  const notifier: VersionedNotifier<SampleData> = {
    post(folder, record) {
      postedVersions.push(record.version);
      for (const l of listeners) l(folder, structuredClone(record));
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const backend: VersionedBackend<SampleData> = {
    read: async () => structuredClone(disk),
    async mutate(_folder, updater) {
      calls++;
      if (calls === 1) {
        disk = { epoch: 'epoch-0', version: 2, data: updater(structuredClone(disk.data)) };
        const committedV2 = structuredClone(disk);
        await new Promise<void>((resolve) => {
          releaseTabACommit = resolve;
        });
        return committedV2;
      }
      disk = { epoch: 'epoch-0', version: 3, data: updater(structuredClone(disk.data)) };
      return structuredClone(disk);
    },
  };

  const makeStore = () =>
    new VersionedStoreCore<SampleData>({
      folder: 'cauldron',
      backend,
      notifier,
      defaultValue: () => ({ flag: false, items: [] }),
      clone: (v) => ({ flag: v.flag, items: [...v.items] }),
      readErrorMessage: 'Sample unreadable.',
    });

  const tabA = makeStore();
  const tabB = makeStore();
  await tabA.loadSafe();
  await tabB.loadSafe();

  const tabASave = tabA.mutate((cur) => ({ ...cur, items: [...cur.items, 'Bot A'] }));
  await new Promise((r) => setTimeout(r, 10));

  await tabB.mutate((cur) => ({ ...cur, items: [...cur.items, 'Bot B'] }));
  assert.equal(tabA.snapshot().version, 3);
  assert.deepEqual(tabA.snapshot().data.items, ['Bot A', 'Bot B']);

  releaseTabACommit();
  const result = await tabASave;
  assert.equal(result.version, 3);
  assert.deepEqual(result.data.items, ['Bot A', 'Bot B']);
  assert.deepEqual(postedVersions, [3], 'must not broadcast older v2 after newer v3 already landed');

  tabA.dispose();
  tabB.dispose();
});

test('VersionedStoreCore tracks monotonic seq across cross-tab updates, delayed stale reads, and cross-epoch recovery', async () => {
  let stored: VersionedRecord<SampleData> = { epoch: 'epoch-0', version: 3, data: { flag: true, items: ['a'] } };
  let corrupt = false;
  let holdReads = false;
  const heldResolvers: Array<() => void> = [];
  const listeners = new Set<(folder: string, record: VersionedRecord<SampleData>) => void>();

  const backend: VersionedBackend<SampleData> = {
    async read() {
      if (holdReads) {
        await new Promise<void>((resolve) => {
          heldResolvers.push(resolve);
        });
      }
      if (corrupt) throw new SyntaxError('corrupt');
      return structuredClone(stored);
    },
    async mutate(_folder, updater, options) {
      if (corrupt && !options?.recover) throw new CorruptStoreError('Sample unreadable.');
      const base = corrupt ? { flag: false, items: [] } : stored.data;
      const nextEpoch = corrupt ? 'epoch-1' : stored.epoch;
      const nextVersion = corrupt ? Math.max(0, options?.minVersion ?? 0) + 1 : stored.version + 1;
      corrupt = false;
      stored = { epoch: nextEpoch, version: nextVersion, data: updater(structuredClone(base)) };
      return structuredClone(stored);
    },
  };
  const notifier: VersionedNotifier<SampleData> = {
    post(folder, record) {
      for (const l of listeners) l(folder, structuredClone(record));
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };

  const makeStore = () =>
    new VersionedStoreCore<SampleData>({
      folder: 'cauldron',
      backend,
      notifier,
      defaultValue: () => ({ flag: false, items: [] }),
      clone: (v) => ({ flag: v.flag, items: [...v.items] }),
      readErrorMessage: 'Read failed.',
    });

  const storeA = makeStore();
  const initial = await storeA.loadSafe();
  assert.equal(initial.epoch, 'epoch-0');
  assert.equal(initial.version, 3);
  const seqBeforeRecovery = initial.seq;

  corrupt = true;
  holdReads = true;
  const storeC = makeStore();
  const recovered = await storeC.mutate((cur) => ({ ...cur, flag: false }), { recover: true });
  assert.equal(recovered.epoch, 'epoch-1');
  assert.equal(recovered.version, 1);

  assert.equal(heldResolvers.length, 1);
  notifier.post('cauldron', { epoch: 'epoch-0', version: 4, data: { flag: true, items: ['stale'] } });

  holdReads = false;
  while (heldResolvers.length > 0) heldResolvers.shift()!();
  await new Promise((r) => setTimeout(r, 30));

  const snap = storeA.snapshot();
  assert.equal(snap.epoch, 'epoch-1');
  assert.equal(snap.version, 1);
  assert.ok(snap.seq > seqBeforeRecovery, 'seq must advance monotonically across epoch-0 v3 -> epoch-1 v1');
  assert.equal(snap.data.flag, false);

  storeA.dispose();
  storeC.dispose();
});

for (const failure of ['open', 'write', 'close', 'after-close'] as const) {
  test(`first OPFS save can be retried after a failure at ${failure} without deleting committed data`, async () => {
    await withFakeOpfs({}, async (files) => {
      const backend = makeSampleBackend();
      await assert.rejects(backend.mutate('cauldron', (cur) => ({ ...cur, items: ['saved'] })), { name: 'QuotaExceededError' });
      if (failure === 'after-close') {
        assert.deepEqual((await backend.read('cauldron'))?.data.items, ['saved']);
      } else {
        assert.equal(files.has('sample.cauldron.json'), false);
      }
      const next = await backend.mutate('cauldron', (cur) => ({ ...cur, flag: true }));
      assert.equal(next.version, failure === 'after-close' ? 2 : 1);
      assert.equal(next.data.flag, true);
      assert.deepEqual(next.data.items, failure === 'after-close' ? ['saved'] : []);
    }, failure);
  });
}

function sampleStore(backend: VersionedBackend<SampleData>) {
  return new VersionedStoreCore<SampleData>({
    folder: 'cauldron',
    backend,
    notifier: { post() {}, subscribe: () => () => {} },
    defaultValue: () => ({ flag: false, items: [] }),
    clone: structuredClone,
    readErrorMessage: 'Sample unreadable.',
  });
}

test('a missing known OPFS file cannot reset saved items on an unrelated edit', async (t) => {
  await withFakeOpfs({}, async (files) => {
    const store = sampleStore(makeSampleBackend());
    t.after(() => store.dispose());
    const saved = await store.mutate((cur) => ({ ...cur, items: ['saved'] }));
    const bytes = files.get('sample.cauldron.json')!;
    files.delete('sample.cauldron.json');
    await assert.rejects(store.mutate((cur) => ({ ...cur, flag: true })), (error: unknown) => {
      assert.equal(files.has('sample.cauldron.json'), false);
      return error instanceof CorruptStoreError;
    });
    assert.deepEqual(await store.loadSafe(), { ...saved, error: 'Sample unreadable.' });
    files.set('sample.cauldron.json', bytes);
    const next = await store.mutate((cur) => ({ ...cur, flag: true }));
    assert.deepEqual(next.data, { flag: true, items: ['saved'] });
    assert.equal(next.version, 2);
  });
});

test('a delayed empty read before the first save does not flag the new file as missing', async (t) => {
  await withFakeOpfs({}, async () => {
    const backend = makeSampleBackend();
    const read = Promise.withResolvers<undefined>();
    const store = sampleStore({ ...backend, read: () => read.promise });
    t.after(() => store.dispose());
    const loading = store.loadSafe();
    const saved = await store.mutate((cur) => ({ ...cur, items: ['saved'] }));
    read.resolve(undefined);
    assert.deepEqual(await loading, saved);
  });
});
