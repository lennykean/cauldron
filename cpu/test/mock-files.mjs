// A tree of files in memory, for mock-kernel.mjs. It starts as the contents of a tar
// archive, such as those in .cache/rootfs.
import { readFileSync } from 'node:fs';

export const kinds = { fifo: 0o010000, character: 0o020000, folder: 0o040000, file: 0o100000, link: 0o120000 };
let lastNumber = 1;

export class Entry {
  constructor(kind, mode, more = {}) {
    this.kind = kind;
    this.mode = mode;
    this.number = ++lastNumber;
    this.links = 1;
    this.time = 1_700_000_000_000 + lastNumber;
    this.data = new Uint8Array(0);
    this.size = 0;
    if (kind === 'folder') this.children = new Map();
    Object.assign(this, more);
  }

  /** Changes the size. New bytes are 0. */
  resize(size) {
    if (size > this.data.length) {
      const larger = new Uint8Array(Math.max(size, this.data.length * 2));
      larger.set(this.data.subarray(0, this.size));
      this.data = larger;
    } else if (size < this.size) {
      this.data = this.own();
      this.data.fill(0, size, this.size);
    }
    this.size = size;
  }

  /** The bytes, for writing. At first they are a part of the archive, which stays as it is. */
  own() {
    if (this.isArchive) {
      this.data = this.data.slice();
      this.isArchive = false;
    }
    return this.data;
  }

  read(offset, length) {
    return this.data.subarray(Math.min(offset, this.size), Math.min(offset + length, this.size));
  }

  write(offset, bytes) {
    if (offset + bytes.length > this.size) this.resize(offset + bytes.length);
    this.own().set(bytes, offset);
    this.time = Date.now();
    return bytes.length;
  }
}

const text = (bytes) => Buffer.from(bytes).toString('latin1').replace(/\0.*$/s, '');
const octal = (bytes) => parseInt(text(bytes).trim() || '0', 8);

/** What a pax header says: lines such as `27 path=usr/bin/thing`. */
function paxValues(bytes) {
  const values = {};
  for (let at = 0; at < bytes.length; ) {
    const space = bytes.indexOf(0x20, at);
    const length = Number(text(bytes.subarray(at, space)));
    if (!(length > 0)) break;
    const [, name, value] = /^([^=]*)=(.*)\n$/s.exec(Buffer.from(bytes.subarray(space + 1, at + length)).toString()) ?? [];
    if (name) values[name] = value;
    at += length;
  }
  return values;
}

/** Reads an archive, and returns the root folder. */
export function readTar(path) {
  const archive = readFileSync(path);
  const root = new Entry('folder', 0o755);
  let pax = {};
  for (let at = 0; at + 512 <= archive.length && archive[at] !== 0; ) {
    const header = archive.subarray(at, at + 512);
    const size = pax.size ? Number(pax.size) : octal(header.subarray(124, 136));
    const data = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156] || 0x30);
    if (type === 'x') {
      pax = paxValues(data);
      continue;
    }
    const prefix = text(header.subarray(345, 500));
    const name = pax.path ?? (prefix ? `${prefix}/` : '') + text(header.subarray(0, 100));
    const target = pax.linkpath ?? text(header.subarray(157, 257));
    const common = { uid: octal(header.subarray(108, 116)), gid: octal(header.subarray(116, 124)),
      time: octal(header.subarray(136, 148)) * 1000 };
    const mode = octal(header.subarray(100, 108)) & 0o7777;
    pax = {};
    const parts = name.split('/').filter((part) => part && part !== '.');
    const last = parts.pop();
    if (last === undefined) continue;
    let folder = root;
    for (const part of parts) {
      if (!folder.children.has(part)) folder.children.set(part, new Entry('folder', 0o755));
      folder = folder.children.get(part);
    }
    if (type === '5') {
      const old = folder.children.get(last);
      if (old) Object.assign(old, common, { mode });
      else folder.children.set(last, new Entry('folder', mode, common));
    } else if (type === '1') {
      let found = root;
      for (const part of target.split('/').filter((part) => part && part !== '.')) found = found?.children?.get(part);
      if (!found) throw new Error(`${path}: ${name} is a link to ${target}, which is not there`);
      found.links++;
      folder.children.set(last, found);
    } else if (type === '2') {
      folder.children.set(last, new Entry('link', 0o777, { ...common, target, size: target.length }));
    } else if (type === '0') {
      folder.children.set(last, new Entry('file', mode, { ...common, data, size, isArchive: true }));
    }
  }
  return root;
}
