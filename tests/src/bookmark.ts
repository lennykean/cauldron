import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Puts a bookmark for Cauldron into a new profile. Chrome and Brave then promise to keep the page's data
 * (`navigator.storage.persist()`). Without that, they delete all of it when the disk is full, also while the page is open.
 */
export function addBookmark(profile: string): void {
  const folder = (id: string, name: string, children: object[] = []) => ({ ...item(id, name), type: 'folder', children });
  // They compare names without the port.
  const page = { ...item('4', 'Cauldron'), type: 'url', url: 'http://cauldron.localhost/' };
  const roots = { bookmark_bar: folder('1', 'Bar', [page]), other: folder('2', 'Other'), synced: folder('3', 'Mobile') };
  mkdirSync(join(profile, 'Default'), { recursive: true });
  writeFileSync(join(profile, 'Default/Bookmarks'), JSON.stringify({ roots, version: 1 }));
}

const item = (id: string, name: string) => ({ id, name, guid: crypto.randomUUID(), date_added: '13300000000000000' });
