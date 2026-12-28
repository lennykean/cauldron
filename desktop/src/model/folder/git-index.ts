// What Git knows about the files of a folder: https://git-scm.com/docs/index-format

/** The mode of a file that can be run. */
export const PROGRAM = 0o100755;
export const LINK = 0o120000;
/** Another repository inside of this one. */
export const REPOSITORY = 0o160000;
/** The last one is for folders. */
const MODES = new Set([0o100644, PROGRAM, LINK, REPOSITORY, 0o040000]);
const FIXED = 62;

/**
 * Reads `.git/index`: the mode of each file, by its path. Files that Git keeps out of the folder on
 * purpose are not in it. Undefined if it is not what this can read.
 */
export function readGitIndex(data: Uint8Array): Map<string, number> | undefined {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder();
  if (data.length < 12 || decoder.decode(data.subarray(0, 4)) !== 'DIRC') return undefined;
  const version = view.getUint32(4);
  if (version < 2 || version > 4) return undefined;
  const files = new Map<string, number>();
  let path = new Uint8Array();
  let at = 12;
  try {
    for (let left = view.getUint32(8); left > 0; left--) {
      const start = at;
      const mode = view.getUint32(at + 24);
      if (!MODES.has(mode)) return undefined;
      const isExtended = view.getUint16(at + 60) & 0x4000;
      const isLeftOut = isExtended && view.getUint16(at + 62) & 0x4000;
      at += FIXED + (isExtended ? 2 : 0);
      if (version === 4) {
        // How many bytes less of the path before, and what comes after them.
        let byte = data[at++]!;
        let less = byte & 127;
        while (byte & 128) {
          byte = data[at++]!;
          less = ((less + 1) << 7) | (byte & 127);
        }
        const end = data.indexOf(0, at);
        const kept = path.length - less;
        const next = new Uint8Array(kept + end - at);
        next.set(path.subarray(0, kept));
        next.set(data.subarray(at, end), kept);
        path = next;
        at = end + 1;
      } else {
        const end = data.indexOf(0, at);
        path = data.slice(at, end);
        // Each entry has a length that can be divided by 8.
        at = start + ((end - start + 8) & ~7);
      }
      if (!isLeftOut) files.set(decoder.decode(path), mode);
    }
  } catch {
    // It ends too early.
    return undefined;
  }
  return files;
}
