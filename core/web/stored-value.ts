/** Small settings in the engine's storage: one value in one store, as JSON. */

import type { Storage } from '../dist/web/wci_core_web.js';

export interface SettingsStorage extends Storage {
  rename(from: string, to: string): Promise<void>;
}

/** Only replace the last saved value after a complete write. Changes to a setting are serialized. */
export async function replaceValue(storage: SettingsStorage, name: string, value: unknown): Promise<void> {
  if (value === null) return storage.delete(name);
  const next = `${name}-next`;
  try {
    await remember(storage, next, value);
    await storage.rename(next, name);
  } catch (error) {
    await storage.delete(next);
    throw error;
  }
}

/** Null deletes it. */
export async function remember(storage: Storage, name: string, value: unknown): Promise<void> {
  if (value === null) return storage.delete(name);
  const store = await storage.open(name, 'write');
  try {
    storage.resize(store, 0);
    storage.write(store, 0, new TextEncoder().encode(JSON.stringify(value)));
    storage.flush(store);
  } finally {
    storage.close(store);
  }
}

/** Null if there is none. */
export async function recall<T>(storage: Storage, name: string): Promise<T | null> {
  if (!(await storage.list()).includes(name)) return null;
  const store = await storage.open(name, 'read');
  try {
    const data = new Uint8Array(storage.size(store));
    storage.read(store, 0, data);
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return null; // The page was closed in the middle of writing it.
  } finally {
    storage.close(store);
  }
}
