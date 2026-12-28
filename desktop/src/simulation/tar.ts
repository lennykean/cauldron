// Tar archives, complete in memory. For image layers and for `docker cp`.

import type { FileType } from '@cauldron/api-client';

export interface TarEntry {
  /** Without a slash at the beginning or the end. Empty for the top folder. */
  path: string;
  type: FileType | 'hardlink';
  mode: number;
  uid: number;
  gid: number;
  /** Milliseconds since 1970. */
  modified: number;
  /** Where a link leads. */
  target?: string;
  data?: Uint8Array;
}

const BLOCK = 512;
const KINDS: Record<string, TarEntry['type']> = {
  '0': 'file',
  '\0': 'file',
  '7': 'file',
  '1': 'hardlink',
  '2': 'symlink',
  '3': 'device',
  '4': 'device',
  '5': 'directory',
  '6': 'pipe',
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function* readTar(bytes: Uint8Array): Generator<TarEntry> {
  let extra: Record<string, string> = {};
  for (let at = 0; at + BLOCK <= bytes.length && bytes[at] !== 0; ) {
    const header = bytes.subarray(at, at + BLOCK);
    const text = (from: number, length: number) => {
      const part = header.subarray(from, from + length);
      const end = part.indexOf(0);
      return decoder.decode(end < 0 ? part : part.subarray(0, end));
    };
    const number = (from: number, length: number) => {
      // Large numbers are binary, with the highest bit set.
      if (header[from]! & 0x80) return header.subarray(from + 1, from + length).reduce((sum, byte) => sum * 256 + byte, 0);
      return parseInt(text(from, length).trim() || '0', 8);
    };
    const kind = String.fromCharCode(header[156]!);
    const size = Number(extra.size ?? number(124, 12));
    const data = bytes.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (kind === 'x') {
      extra = { ...extra, ...readRecords(data) };
    } else if (kind === 'L' || kind === 'K') {
      extra[kind === 'L' ? 'path' : 'linkpath'] = decoder.decode(data).replace(/\0.*$/s, '');
    } else if (kind !== 'g') {
      const prefix = text(257, 5) === 'ustar' ? text(345, 155) : '';
      const name = extra.path ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
      const type = KINDS[kind] ?? 'file';
      yield {
        path: name.replace(/^(\.?\/)+|\/+$/g, '').replace(/^\.$/, ''),
        type,
        mode: number(100, 8) & 0o7777,
        uid: Number(extra.uid ?? number(108, 8)),
        gid: Number(extra.gid ?? number(116, 8)),
        modified: Math.round(Number(extra.mtime ?? number(136, 12)) * 1000),
        ...((type === 'symlink' || type === 'hardlink') && { target: extra.linkpath ?? text(157, 100) }),
        ...(type === 'file' && { data }),
      };
      extra = {};
    }
  }
}

/** `LENGTH NAME=VALUE\n`, where the length counts the whole record. */
function readRecords(data: Uint8Array): Record<string, string> {
  const records: Record<string, string> = {};
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(32, at);
    const length = parseInt(decoder.decode(data.subarray(at, space)));
    if (!(length > 0)) break;
    const [name, ...value] = decoder.decode(data.subarray(space + 1, at + length - 1)).split('=');
    records[name!] = value.join('=');
    at += length;
  }
  return records;
}

export function writeTar(entries: Iterable<TarEntry>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const add = (data: Uint8Array) => {
    blocks.push(data);
    const rest = data.length % BLOCK;
    if (rest) blocks.push(new Uint8Array(BLOCK - rest));
  };
  for (const entry of entries) {
    const path = entry.type === 'directory' ? `${entry.path}/`.replace(/^\/$/, './') : entry.path;
    const data = entry.data ?? new Uint8Array();
    const long: string[] = [];
    if (encoder.encode(path).length > 100) long.push(record('path', path));
    if (encoder.encode(entry.target ?? '').length > 100) long.push(record('linkpath', entry.target!));
    if (long.length > 0) {
      const records = encoder.encode(long.join(''));
      add(header({ ...entry, type: 'file' }, 'PaxHeader', 'x', records.length));
      add(records);
    }
    const kind = Object.keys(KINDS).find((kind) => KINDS[kind] === entry.type) ?? '0';
    add(header(entry, path, kind, data.length));
    if (data.length > 0) add(data);
  }
  blocks.push(new Uint8Array(2 * BLOCK));
  return join(blocks);
}

function record(name: string, value: string): string {
  const rest = encoder.encode(` ${name}=${value}\n`).length;
  let length = rest;
  // The length counts its own digits.
  while (rest + String(length).length !== length) length = rest + String(length).length;
  return `${length} ${name}=${value}\n`;
}

function header(entry: TarEntry, path: string, kind: string, size: number): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const text = (at: number, value: string, length: number) => void block.set(encoder.encode(value).subarray(0, length), at);
  const octal = (at: number, value: number, length: number) => text(at, value.toString(8).padStart(length - 1, '0'), length);
  text(0, path, 100);
  octal(100, entry.mode, 8);
  octal(108, entry.uid, 8);
  octal(116, entry.gid, 8);
  octal(124, size, 12);
  octal(136, Math.floor(entry.modified / 1000), 12);
  text(148, '        ', 8);
  text(156, kind, 1);
  text(157, entry.target ?? '', 100);
  text(257, 'ustar\u000000', 8);
  octal(148, block.reduce((sum, byte) => sum + byte, 0), 7);
  return block;
}

export function join(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}
