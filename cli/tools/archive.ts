// Writes tar archives. The same entries make the same bytes, on every PC.

export interface Entry {
  /** Without a slash at the beginning. */
  path: string;
  /** A file has contents, a link has a target, and a folder has neither. */
  content?: Uint8Array;
  link?: string;
  mode: number;
}

/** The time of all files, in seconds. A real one would make other bytes each time. */
export const TIME = Date.UTC(2026, 11, 24) / 1000;

const BLOCK = 512;
/** The largest sizes of the fields for a path. */
const NAME = 100;
const PREFIX = 155;

/** Everything belongs to root. */
export function writeTar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const { path, content, link, mode } of entries) {
    const kind = content ? '0' : link === undefined ? '5' : '2';
    const [prefix, name] = split(kind === '5' ? `${path}/` : path);
    if (Buffer.byteLength(link ?? '') > NAME) throw new Error(`The link ${path} is too long for a header`);
    const size = content?.length ?? 0;
    const header = Buffer.alloc(BLOCK);
    header.write(name, 0);
    header.write(octal(mode, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(size, 12), 124);
    header.write(octal(TIME, 12), 136);
    header.write(' '.repeat(8), 148);
    header.write(kind, 156);
    header.write(link ?? '', 157);
    header.write('ustar\x0000', 257);
    header.write('root', 265);
    header.write('root', 297);
    header.write(prefix, 345);
    const sum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(header);
    if (content) parts.push(Buffer.from(content), Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK));
  }
  return Buffer.concat([...parts, Buffer.alloc(2 * BLOCK)]);
}

/** A long path has its first folders in a field of their own. */
function split(path: string): [prefix: string, name: string] {
  if (Buffer.byteLength(path) <= NAME) return ['', path];
  for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) {
    const [prefix, name] = [path.slice(0, at), path.slice(at + 1)];
    if (name && Buffer.byteLength(name) <= NAME && Buffer.byteLength(prefix) <= PREFIX) return [prefix, name];
  }
  throw new Error(`${path} is too long for a header`);
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}
