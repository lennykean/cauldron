// Reads tar archives that are in memory as a whole: `docker export`, image layers.
// Knows the format of POSIX with its extended headers, and GNU's long names.

export type EntryKind = 'file' | 'directory' | 'symlink' | 'link' | 'character' | 'block' | 'pipe';

export interface Entry {
  /** Without a slash at the beginning or the end. Empty for the archive's root. */
  path: string;
  kind: EntryKind;
  mode: number;
  uid: number;
  gid: number;
  /** Milliseconds since 1970. */
  modified: number;
  /** Where a symlink leads, or the path of the file that a hard link is the same as. */
  target: string;
  /** Numbers of a device. */
  major: number;
  minor: number;
  /** A view of the archive, not a copy. */
  content: Uint8Array;
  /** The same with everything that belongs to it: its headers, and the zeros at the end. */
  raw: Uint8Array;
}

const BLOCK = 512;

const KINDS: Record<string, EntryKind> = {
  '0': 'file',
  '\0': 'file',
  '7': 'file',
  '1': 'link',
  '2': 'symlink',
  '3': 'character',
  '4': 'block',
  '5': 'directory',
  '6': 'pipe',
};

const decoder = new TextDecoder();

export function* readTar(archive: Uint8Array): Generator<Entry> {
  // Settings from the extended headers: for all following entries, and for the next one.
  let common: Record<string, string> = {};
  let extra: Record<string, string> = {};
  let start = 0;
  for (let at = 0; at + BLOCK <= archive.length; ) {
    // The header is copied, because browsers do not decode text in shared memory.
    const header = archive.slice(at, at + BLOCK);
    at += BLOCK;
    if (header.every((byte) => byte === 0)) {
      start = at;
      continue;
    }
    const type = String.fromCharCode(header[156]);
    const settings = { ...common, ...extra };
    const size = settings.size ? Number(settings.size) : readNumber(header, 124, 12);
    const content = archive.subarray(at, at + size);
    if (content.length < size) throw new Error('The archive ends in the middle of a file');
    at += Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      extra = { ...extra, ...readSettings(content.slice()) };
      continue;
    }
    if (type === 'g') {
      common = { ...common, ...readSettings(content.slice()) };
      continue;
    }
    if (type === 'L' || type === 'K') {
      extra[type === 'L' ? 'path' : 'linkpath'] = readText(content.slice(), 0, size);
      continue;
    }
    extra = {};
    const raw = archive.subarray(start, at);
    start = at;
    const kind = KINDS[type];
    if (!kind) continue;
    // Old GNU archives have other things where POSIX has the first part of the path.
    const isPosix = readText(header, 257, 6) === 'ustar' && header[263] === 0x30;
    const prefix = isPosix ? readText(header, 345, 155) : '';
    const name = settings.path ?? (prefix ? `${prefix}/` : '') + readText(header, 0, 100);
    yield {
      path: cleanPath(name),
      kind: kind === 'file' && name.endsWith('/') ? 'directory' : kind,
      mode: readNumber(header, 100, 8) & 0o7777,
      uid: settings.uid ? Number(settings.uid) : readNumber(header, 108, 8),
      gid: settings.gid ? Number(settings.gid) : readNumber(header, 116, 8),
      modified: settings.mtime ? Number(settings.mtime) * 1000 : readNumber(header, 136, 12) * 1000,
      target: settings.linkpath ?? readText(header, 157, 100),
      major: readNumber(header, 329, 8),
      minor: readNumber(header, 337, 8),
      content: kind === 'file' ? content : archive.subarray(0, 0),
      raw,
    };
  }
}

/** `./a//b/` becomes `a/b`. An archive must not lead out of its folder, so `..` stays inside. */
export function cleanPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function readText(bytes: Uint8Array, start: number, length: number): string {
  const field = bytes.subarray(start, start + length);
  const end = field.indexOf(0);
  return decoder.decode(end < 0 ? field : field.subarray(0, end));
}

/** A number in octal digits, or in binary if it is too large for that. */
function readNumber(bytes: Uint8Array, start: number, length: number): number {
  if (bytes[start] & 0x80) {
    let value = bytes[start] & 0x7f;
    for (let at = start + 1; at < start + length; at++) value = value * 256 + bytes[at];
    return value;
  }
  return parseInt(readText(bytes, start, length).trim() || '0', 8);
}

/** Lines of the form `LENGTH NAME=VALUE`, where the length is that of the whole line. */
function readSettings(bytes: Uint8Array): Record<string, string> {
  const settings: Record<string, string> = {};
  for (let at = 0; at < bytes.length; ) {
    const space = bytes.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number(decoder.decode(bytes.subarray(at, space)));
    if (!length) break;
    const line = decoder.decode(bytes.subarray(space + 1, at + length - 1));
    const equals = line.indexOf('=');
    settings[line.slice(0, equals)] = line.slice(equals + 1);
    at += length;
  }
  return settings;
}
