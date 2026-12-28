// `path`. The container has Linux's paths. Those of Windows only come up when somebody asks for them by name.

const posix = require('path-browserify');

const toPosix = (path) => path.replaceAll('\\', '/');
const toWindows = (path) => path.replaceAll('/', '\\');
/** `C:\a` as `['C:', '/a']` */
const split = (path) => {
  const [, drive, rest] = /^([a-z]:)?(.*)$/is.exec(path);
  return [drive ?? '', toPosix(rest)];
};
const each = (run) => (path, ...rest) => {
  const [drive, inside] = split(path);
  return drive + toWindows(run(inside, ...rest));
};

const win32 = {
  sep: '\\',
  delimiter: ';',
  normalize: each(posix.normalize),
  dirname: each(posix.dirname),
  basename: (path, end) => posix.basename(split(path)[1], end),
  extname: (path) => posix.extname(split(path)[1]),
  isAbsolute: (path) => posix.isAbsolute(split(path)[1]),
  join: (...parts) => win32.normalize(parts.filter(Boolean).join('\\')),
  resolve: (...parts) => {
    const last = parts.findLastIndex((part) => win32.isAbsolute(part));
    return win32.normalize(parts.slice(Math.max(last, 0)).join('\\'));
  },
  relative: (from, to) => {
    const [one, other] = [split(from), split(to)];
    return one[0].toLowerCase() === other[0].toLowerCase() ? toWindows(posix.relative(one[1], other[1])) : to;
  },
  parse: (path) => {
    const [drive, inside] = split(path);
    const { root, dir, base, ext, name } = posix.parse(inside);
    return { root: drive + toWindows(root), dir: drive + toWindows(dir), base, ext, name };
  },
  format: ({ dir, root = '', base, name = '', ext = '' }) => (dir ? `${dir}\\` : root) + (base ?? name + ext),
  toNamespacedPath: (path) => path,
};

module.exports = Object.assign(posix, { posix, win32, toNamespacedPath: (path) => path });
win32.posix = posix;
win32.win32 = win32;
