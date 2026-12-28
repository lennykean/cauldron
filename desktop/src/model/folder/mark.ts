/** A file on this PC, or in the copy of a folder in a project. */
export interface MarkedItem {
  path: string;
  file?: { size: number; arrayBuffer(): Promise<ArrayBuffer | undefined> };
}

/** Reading more than this takes too long. Then nobody knows whether they are the same files, and the person says it. */
const MOST = 64 * 1024 * 1024;

const sumOf = async (data: BufferSource): Promise<string> => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** A sum of everything that is in the files. Somebody else can easily have files with the same names and sizes. */
export async function markOf(items: readonly MarkedItem[]): Promise<string | undefined> {
  const files = items.flatMap(({ path, file }) => (file ? [{ path, file }] : [])).sort((a, b) => (a.path < b.path ? -1 : 1));
  // Browsers only have sums on a page that nobody could have changed on its way.
  if (!globalThis.crypto?.subtle || files.length === 0 || files.reduce((all, { file }) => all + file.size, 0) > MOST) return undefined;
  const sums: [string, string][] = [];
  for (const { path, file } of files) {
    const data = await file.arrayBuffer();
    if (!data || data.byteLength !== file.size) return undefined;
    sums.push([path, await sumOf(data)]);
  }
  return sumOf(new TextEncoder().encode(JSON.stringify(sums)));
}
