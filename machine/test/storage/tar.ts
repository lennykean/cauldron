// Writes tar archives with everything that they can have, and lists what is in one. The machine
// has its own code for both, so nothing here uses that.
import { readTar } from '../../src/tar.ts';
import { sha256 } from '../images/registry.ts';

const TYPES = { file: '0', link: '1', symlink: '2', character: '3', block: '4', directory: '5', pipe: '6' };

export interface Entry {
  path: string;
  kind?: keyof typeof TYPES;
  mode?: number;
  owner?: [uid: number, gid: number];
  /** In seconds since 1970. */
  modified?: number;
  /** Where a link leads. */
  target?: string;
  device?: [major: number, minor: number];
  content?: string | Uint8Array;
}

export function pack(entries: Entry[]): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [];
  for (const { path, kind = 'file', mode = 0o644, owner = [0, 0], modified = 0, target = '', device = [0, 0], content = '' } of entries) {
    const data = Buffer.from(content as Uint8Array);
    const header = Buffer.alloc(512);
    const number = (value: number, at: number, digits: number) => header.write(`${value.toString(8).padStart(digits, '0')}\0`, at);
    header.write(path, 0);
    number(mode, 100, 7);
    number(owner[0], 108, 7);
    number(owner[1], 116, 7);
    number(data.length, 124, 11);
    number(modified, 136, 11);
    header.write('        ', 148);
    header.write(TYPES[kind], 156);
    header.write(target, 157);
    header.write('ustar\x0000', 257);
    number(device[0], 329, 7);
    number(device[1], 337, 7);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(header, data, Buffer.alloc(-data.length & 511));
  }
  return new Uint8Array(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** Times after this are from the test itself, and differ each time. */
const RECENTLY = Date.now() / 1000 - 24 * 3600;

/** One line for each entry, in the order of the archive. */
export function listOf(archive: Uint8Array): string[] {
  return Array.from(readTar(archive), ({ path, kind, mode, uid, gid, modified, target, major, minor, content }) => {
    const seconds = modified / 1000;
    const parts = [path || '/', kind, mode.toString(8), `${uid}:${gid}`, seconds > RECENTLY ? 'now' : seconds];
    if (kind === 'file') parts.push(content.length < 20 ? JSON.stringify(Buffer.from(content).toString()) : `${content.length} ${sha256(content).slice(7, 15)}`);
    if (kind === 'character' || kind === 'block') parts.push(`${major},${minor}`);
    if (target) parts.push(`-> ${target}`);
    return parts.join(' ');
  });
}
