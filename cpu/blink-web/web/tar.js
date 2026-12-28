// Unpacks a root file system (the output of `docker export`) into Emscripten's
// in-memory file system. File contents are not copied: each file is a view on
// the archive until somebody writes to it.

const decoder = new TextDecoder();
// The archive can be in shared memory, which TextDecoder refuses to read.
const text = { decode: (bytes) => decoder.decode(bytes.slice()) };

function field(block, offset, length) {
  let end = offset;
  while (end < offset + length && block[end]) end++;
  return text.decode(block.subarray(offset, end));
}

function pax(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    let sp = i;
    while (data[sp] !== 0x20) sp++;
    const size = parseInt(text.decode(data.subarray(i, sp)), 10);
    const line = text.decode(data.subarray(sp + 1, i + size - 1));
    const eq = line.indexOf('=');
    out[line.slice(0, eq)] = line.slice(eq + 1);
    i += size;
  }
  return out;
}

export function unpack(FS, archive) {
  const links = [];
  let files = 0, bytes = 0, longName = '', longLink = '', extra = {};
  for (let at = 0; at + 512 <= archive.length;) {
    const head = archive.subarray(at, at + 512);
    if (!head[0]) { at += 512; continue; }
    const size = parseInt(field(head, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(head[156] || 0x30);
    const data = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { extra = pax(data); continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = field(data, 0, size); continue; }
    if (type === 'K') { longLink = field(data, 0, size); continue; }
    const prefix = field(head, 345, 155);
    let name = extra.path || longName || (prefix ? prefix + '/' : '') + field(head, 0, 100);
    const target = extra.linkpath || longLink || field(head, 157, 100);
    const mode = parseInt(field(head, 100, 8).trim() || '755', 8) & 0o7777;
    longName = longLink = '';
    extra = {};
    name = '/' + name.replace(/^\.?\//, '').replace(/\/$/, '');
    if (name === '/' || /^\/(dev|proc)(\/|$)/.test(name)) continue;
    const slash = name.lastIndexOf('/');
    FS.mkdirTree(name.slice(0, slash) || '/');
    if (type === '5') {
      if (!FS.analyzePath(name).exists) FS.mkdir(name);
      FS.chmod(name, mode);
    } else if (type === '2') {
      if (!FS.analyzePath(name, true).exists) FS.symlink(target, name);
    } else if (type === '1') {
      links.push([name, '/' + target.replace(/^\.?\//, '')]);
    } else if (type === '0' || type === '7') {
      const node = FS.create(name, mode);
      node.contents = data;
      node.usedBytes = size;
      files++;
      bytes += size;
    }
  }
  for (const [name, target] of links) {
    const from = FS.lookupPath(target).node;
    const node = FS.create(name, from.mode);
    node.contents = from.contents;
    node.usedBytes = from.usedBytes;
  }
  return { files, bytes };
}
