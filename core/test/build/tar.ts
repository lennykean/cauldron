/** Reads and writes tar archives. */

export interface Entry {
  path: string;
  type: 'file' | 'folder' | 'link' | 'hard link' | 'pipe' | 'device';
  mode: number;
  uid: number;
  gid: number;
  /** In seconds. */
  time: number;
  /** Of a link. */
  target?: string;
  content?: Uint8Array;
  /** Such as `security.capability`. */
  attributes?: Record<string, string>;
}

const types = { 0: 'file', 1: 'hard link', 2: 'link', 3: 'device', 4: 'device', 5: 'folder', 6: 'pipe' } as const;

export function writeTar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const { path, type, mode, uid, gid, time, target = '', content = new Uint8Array() } of entries) {
    const header = Buffer.alloc(512);
    const number = (value: number, start: number, length: number) => header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, start);
    header.write(path, 0);
    number(mode, 100, 8);
    number(uid, 108, 8);
    number(gid, 116, 8);
    number(content.length, 124, 12);
    number(time, 136, 12);
    header.write(Object.entries(types).find(([, name]) => name === type)![0], 156);
    header.write(target, 157);
    header.write('ustar\x0000', 257);
    header.fill(' ', 148, 156);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(header, Buffer.from(content), Buffer.alloc(-content.length & 511));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

export function readTar(archive: Uint8Array): Entry[] {
  const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const entries: Entry[] = [];
  let more: Record<string, string> = {};
  for (let at = 0; at + 512 <= bytes.length && bytes[at] !== 0; ) {
    const text = (start: number, length: number) => {
      const field = bytes.subarray(at + start, at + start + length);
      const end = field.indexOf(0);
      return field.subarray(0, end < 0 ? length : end).toString();
    };
    const number = (start: number, length: number) => {
      const field = bytes.subarray(at + start, at + start + length);
      // Numbers that do not fit are not text.
      return field[0]! >= 0x80 ? Number(BigInt(`0x${field.toString('hex')}`) & ((1n << BigInt(length * 8 - 1)) - 1n)) : parseInt(text(start, length).trim() || '0', 8);
    };
    const size = Number(more['size'] ?? number(124, 12));
    const content = bytes.subarray(at + 512, at + 512 + size);
    const flag = text(156, 1) || '0';
    const start = text(257, 5) === 'ustar' ? text(345, 155) : '';
    const name = text(0, 100);
    const header = { path: more['path'] ?? (start ? `${start}/${name}` : name), mode: number(100, 8), uid: Number(more['uid'] ?? number(108, 8)), gid: Number(more['gid'] ?? number(116, 8)), time: Number(more['mtime'] ?? number(136, 12)), target: more['linkpath'] ?? text(157, 100) };
    at += 512 + Math.ceil(size / 512) * 512;
    if (flag === 'x') {
      more = readRecords(content);
    } else if (flag === 'L' || flag === 'K') {
      more = { ...more, [flag === 'L' ? 'path' : 'linkpath']: content.toString().replace(/\0+$/, '') };
    } else if (flag !== 'g') {
      const type = types[Number(flag) as keyof typeof types] ?? 'file';
      const attributes = Object.entries(more).filter(([key]) => key.startsWith('SCHILY.xattr.'));
      entries.push({ ...header, type, content: type === 'file' ? content : undefined, attributes: Object.fromEntries(attributes.map(([key, value]) => [key.slice(13), value])) });
      more = {};
    }
  }
  return entries;
}

/** Such as `30 mtime=1234567890.123456789\n`. */
function readRecords(content: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  for (let at = 0; at < content.length; ) {
    const space = content.indexOf(' ', at);
    const length = Number(content.subarray(at, space));
    const [, key, value] = /^([^=]*)=([^]*)\n$/.exec(content.subarray(space + 1, at + length).toString('latin1'))!;
    records[key!] = key!.startsWith('SCHILY') ? value! : Buffer.from(value!, 'latin1').toString();
    at += length;
  }
  return records;
}
