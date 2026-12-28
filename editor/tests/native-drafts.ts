import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

// An IndexedDB stand-in with no writes, upgrades or unrelated stores.
export function nativeDrafts(t: TestContext, entries: Map<string, string | Uint8Array>) {
  const reads: string[] = [];
  const request = (result: unknown) => {
    const req = { result, onsuccess() {} };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const store = {
    getAllKeys: () => request([...entries.keys()]),
    get(key: string) { reads.push(key); return request(entries.get(key)); },
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction(name: string, mode: string) {
      assert.equal(name, 'vscode-userdata-store');
      assert.equal(mode, 'readonly');
      return { objectStore: () => store };
    },
    close() {},
  };
  const globals = {
    indexedDB: { databases: async () => [{ name: 'vscode-web-db' }], open(name: string) { assert.equal(name, 'vscode-web-db'); return request(db); } },
    IDBKeyRange: { bound() {} },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return reads;
}
