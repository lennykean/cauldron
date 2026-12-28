// The browser's databases of this page as text, and back: the settings and the state of VS Code.

interface Store {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
  entries: [key: unknown, value: unknown][];
}

export interface Database {
  name: string;
  version: number;
  stores: Store[];
  /** Older backups cannot distinguish empty databases from ones with only local records. */
  empty?: true;
}

/** Reads all databases. What cannot be written into a file is left out, such as a key that no script may read. */
export async function readDatabases(): Promise<Database[]> {
  const all: Database[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    const database = await answerOf(indexedDB.open(name));
    try {
      const saved = await Promise.all([...database.objectStoreNames].map(store => readStore(database, store)));
      const backup: Database = { name, version: database.version, stores: saved.map(item => item.store) };
      if (saved.every(item => item.empty)) backup.empty = true;
      all.push(backup);
    } finally {
      database.close();
    }
  }
  return all;
}

async function readStore(database: IDBDatabase, name: string): Promise<{ store: Store; empty: boolean }> {
  const store = database.transaction(name).objectStore(name);
  const [keys, values] = await Promise.all([answerOf(store.getAllKeys()), answerOf(store.getAll())]);
  const indexes = [...store.indexNames].map((index) => {
    const { keyPath, unique, multiEntry } = store.index(index);
    return { name: index, keyPath, unique, multiEntry };
  });
  const entries = keys.flatMap((key, i): Store['entries'] => (canBeText(values[i]) ? [[toText(key), toText(values[i])]] : []));
  return { store: { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes, entries }, empty: !keys.length };
}

/** Check the JSON representation before any database or engine file is removed. */
export function validDatabases(databases: Database[]): boolean {
  return namedList(databases) && databases.every(({ version, stores, empty }) =>
    Number.isSafeInteger(version) && version > 0 && namedList(stores) && stores.every(validStore)
    && (empty === undefined || (empty === true && stores.every(store => !store.entries.length))));
}

function namedList(values: { name: string }[]): boolean {
  return Array.isArray(values) && values.every(value => typeof value?.name === 'string')
    && new Set(values.map(value => value.name)).size === values.length;
}

function validKeyPath(path: string | string[]): boolean {
  // The empty path denotes the value itself. Otherwise each part names a property.
  const valid = (key: string) => typeof key === 'string' && (key === '' || key.split('.').every(part =>
    /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(part)));
  return Array.isArray(path) ? path.every(valid) : valid(path);
}

/** IndexedDB follows own properties. The only primitive property available in a backup is string length. */
function keyAt(value: unknown, path: string | string[]): unknown {
  if (Array.isArray(path)) return path.map(part => keyAt(value, part));
  if (path === '') return value;
  for (const part of path.split('.')) {
    if (typeof value === 'string' && part === 'length') value = value.length;
    else if (value && typeof value === 'object' && Object.hasOwn(value, part)) value = (value as Record<string, unknown>)[part];
    else return undefined;
  }
  return value;
}

function sameKey(a: unknown, b: unknown): a is IDBValidKey {
  try {
    return indexedDB.cmp(a, b) === 0;
  } catch (error) {
    // An invalid key rejects a record but simply leaves it out of an index.
    if ((error as Error).name === 'DataError') return false;
    throw error;
  }
}

type EntryKey = { key: IDBValidKey; row: number };

function uniqueKeys(keys: EntryKey[]): boolean {
  // IndexedDB compares compound, binary and date keys by value. A multi-entry index
  // may receive the same key several times from a single record.
  keys.sort((a, b) => indexedDB.cmp(a.key, b.key));
  return keys.every(({ key, row }, i) => !i || row === keys[i - 1].row || indexedDB.cmp(key, keys[i - 1].key) !== 0);
}

function validStore({ keyPath, autoIncrement, indexes, entries }: Store): boolean {
  if (typeof autoIncrement !== 'boolean' || (keyPath !== null && !validKeyPath(keyPath))) return false;
  if (autoIncrement && (keyPath === '' || Array.isArray(keyPath))) return false;
  if (!namedList(indexes) || !indexes.every(index =>
    validKeyPath(index.keyPath) && typeof index.unique === 'boolean' && typeof index.multiEntry === 'boolean'
    && !(index.multiEntry && Array.isArray(index.keyPath)))) return false;

  if (!Array.isArray(entries)) return false;
  const primary: EntryKey[] = [];
  const unique = indexes.filter(index => index.unique).map(index => ({ ...index, keys: [] as EntryKey[] }));
  for (const [row, entry] of entries.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const key = fromText(entry[0]);
    const value = fromText(entry[1]);
    // For an inline key, put() ignores the archived key. Even generated keys
    // must already be present in the record returned at backup time.
    if (!sameKey(key, keyPath === null ? key : keyAt(value, keyPath))) return false;
    primary.push({ key, row });
    for (const index of unique) {
      const part = keyAt(value, index.keyPath);
      for (const item of index.multiEntry && Array.isArray(part) ? part : [part]) {
        if (sameKey(item, item)) index.keys.push({ key: item, row });
      }
    }
  }
  return uniqueKeys(primary) && unique.every(index => uniqueKeys(index.keys));
}

/** An unmarked list of empty stores may have omitted local records. */
function replacesDatabase({ empty, stores }: Database): boolean {
  return empty === true || stores.some(store => store.entries.length);
}

/** A backup can include some records from a database and omit others, such as a browser key. */
export async function checkDatabaseTargets(databases: Database[]): Promise<void> {
  const targets = databases.filter(replacesDatabase);
  if (!targets.length) return;
  const existing = new Set((await indexedDB.databases()).map(database => database.name));
  for (const { name } of targets) {
    if (!existing.has(name)) continue;
    const database = await answerOf(indexedDB.open(name));
    try {
      for (const store of database.objectStoreNames) await checkRecords(database.transaction(store).objectStore(store));
    } finally {
      database.close();
    }
  }
}

/** Inspect one value at a time instead of loading the destination database into memory. */
function checkRecords(store: IDBObjectStore): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = store.openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      try {
        const cursor = request.result;
        if (!cursor) resolve();
        else if (!canBeText(cursor.value)) reject(new Error('Restore would delete local-only database records.'));
        else cursor.continue();
      } catch (error) {
        reject(error);
      }
    };
  });
}

/** Replace databases by name. */
export async function writeDatabases(databases: Database[]): Promise<void> {
  for (const { name, version, stores } of databases.filter(replacesDatabase)) {
    await answerOf(indexedDB.deleteDatabase(name));
    const opening = indexedDB.open(name, version);
    opening.onupgradeneeded = () => {
      for (const { name, keyPath, autoIncrement, indexes } of stores) {
        const store = opening.result.createObjectStore(name, { keyPath, autoIncrement });
        for (const { name, keyPath, unique, multiEntry } of indexes) store.createIndex(name, keyPath, { unique, multiEntry });
      }
    };
    const database = await answerOf(opening);
    try {
      for (const { name, keyPath, entries } of stores) {
        if (!entries.length) continue;
        const change = database.transaction(name, 'readwrite');
        const store = change.objectStore(name);
        for (const [key, value] of entries) store.put(fromText(value), ...(keyPath === null ? [fromText(key) as IDBValidKey] : []));
        await new Promise<void>((resolve, reject) => {
          change.oncomplete = () => resolve();
          change.onabort = () => reject(change.error);
        });
      }
    } finally {
      database.close();
    }
  }
}

const TYPE = '$type';

function canBeText(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof Date) return true;
  if (Array.isArray(value)) return value.every(canBeText);
  return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(canBeText);
}

function toText(value: unknown): unknown {
  if (value === undefined) return { [TYPE]: 'undefined' };
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return { [TYPE]: 'bytes', value: value.toBase64() };
  if (value instanceof ArrayBuffer) return { [TYPE]: 'buffer', value: new Uint8Array(value).toBase64() };
  if (value instanceof Date) return { [TYPE]: 'date', value: value.getTime() };
  if (Array.isArray(value)) return value.map(toText);
  return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, toText(part)]));
}

function fromText(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(fromText);
  const { [TYPE]: type, value: inner } = value as { [TYPE]?: string; value?: unknown };
  if (type === 'undefined') return undefined;
  if (type === 'bytes') return Uint8Array.fromBase64(inner as string);
  if (type === 'buffer') return Uint8Array.fromBase64(inner as string).buffer;
  if (type === 'date') return new Date(inner as number);
  return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, fromText(part)]));
}

export const answerOf = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    // Another window has it open. That one closes it, or the deletion comes as soon as it is gone.
  });
