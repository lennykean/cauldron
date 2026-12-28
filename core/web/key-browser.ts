/**
 * The key for the person's logins, in the browser. No script can read it, and that includes ours: the browser only
 * uses it for this origin.
 */

const DATABASE = 'cauldron-keys';
const STORE = 'keys';

/** After the browser has deleted its databases: writes a key there again that is still in use. */
export async function saveKeyAgain(folder: string, key: CryptoKey): Promise<void> {
  const database = await openDatabase();
  try {
    await write(database, (store) => store.put(key, folder));
  } finally {
    database.close();
  }
}

/** The key of a folder in the private file system. Makes one if there is none. Only one engine at a time may ask. */
export async function openKey(folder: string): Promise<CryptoKey> {
  const database = await openDatabase();
  try {
    const known: CryptoKey | undefined = await resultOf(database.transaction(STORE).objectStore(STORE).get(folder));
    if (known) return known;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await write(database, (store) => store.add(key, folder));
    return key;
  } finally {
    database.close();
  }
}

/** What was encrypted with a key must never be on the disk without it, also after a power failure. */
function write(database: IDBDatabase, act: (store: IDBObjectStore) => void): Promise<void> {
  const transaction = database.transaction(STORE, 'readwrite', { durability: 'strict' });
  act(transaction.objectStore(STORE));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  return resultOf(request);
}

const resultOf = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
