// The small programs of BusyBox and Debian that people type into a terminal.
// Their output and their messages are the real ones, as far as they go.

import { FileError, sizeOf, type FileTreeNode, type NamedNode } from '../files.ts';
import { fetchOnce, headerOf, readAll, type HeaderList } from '../http.ts';
import { KERNEL_VERSION } from '../kernel.ts';
import { LookupError, type Main, type Process } from '../process.ts';
import { join } from '../tar.ts';
import { parts } from './dates.ts';
import { BUILTINS, findInPath } from './shell.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const now = (process: Process) => process.container.kernel.clock.now();
const isBusybox = (process: Process) => process.files.look('/bin/busybox') !== null;

/** Options such as `-la`, `-n 5`, `-n5` and `--name=value`. `valued` are the letters that take a value. */
function readOptions(process: Process, valued = ''): { flags: Set<string>; values: Record<string, string>; rest: string[] } {
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  const rest: string[] = [];
  const args = process.args.slice(1);
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    if (arg === '--') {
      rest.push(...args);
      break;
    }
    if (arg.startsWith('--')) {
      const [name = '', value] = arg.slice(2).split(/=(.*)/s);
      if (value === undefined) flags.add(name);
      else values[name] = value;
    } else if (/^-\d+$/.test(arg) && valued.includes('n')) {
      values.n = arg.slice(1);
    } else if (arg.length > 1 && arg.startsWith('-')) {
      for (let i = 1; i < arg.length; i++) {
        const letter = arg[i]!;
        if (!valued.includes(letter)) {
          flags.add(letter);
          continue;
        }
        values[letter] = arg.slice(i + 1) || (args.shift() ?? '');
        break;
      }
    } else {
      rest.push(arg);
    }
  }
  return { flags, values, rest };
}

/** How BusyBox and GNU say that something did not work with a file. */
const COMPLAINTS: Record<string, [busybox: string, gnu: string]> = {
  cat: ["can't open 'PATH'", 'PATH'],
  cp: ["can't stat 'PATH'", "cannot stat 'PATH'"],
  head: ['PATH', "cannot open 'PATH' for reading"],
  ln: ['PATH', "failed to create symbolic link 'PATH'"],
  ls: ['PATH', "cannot access 'PATH'"],
  mkdir: ["can't create directory 'PATH'", "cannot create directory 'PATH'"],
  mv: ["can't rename 'PATH'", "cannot stat 'PATH'"],
  rm: ["can't remove 'PATH'", "cannot remove 'PATH'"],
  rmdir: ["'PATH'", "failed to remove 'PATH'"],
  stat: ["can't stat 'PATH'", "cannot statx 'PATH'"],
  tail: ["can't open 'PATH'", "cannot open 'PATH' for reading"],
  touch: ['PATH', "cannot touch 'PATH'"],
};

function complain(process: Process, path: string, error: FileError): Promise<void> {
  const place = (COMPLAINTS[process.name]?.[isBusybox(process) ? 0 : 1] ?? 'PATH').replace('PATH', path);
  return process.complain(`${process.name}: ${place}: ${error.message}\n`);
}

/** Does something with each path, and goes on after a mistake. */
async function forEach(process: Process, paths: string[], action: (path: string) => void | Promise<void>): Promise<number> {
  let status = 0;
  for (const path of paths) {
    try {
      await action(path);
    } catch (error) {
      if (!(error instanceof FileError)) throw error;
      await complain(process, path, error);
      status = 1;
    }
  }
  return status;
}

/** Everything from the files or from standard input. */
async function* inputs(process: Process, paths: string[]): AsyncGenerator<{ name: string; data: Uint8Array }> {
  for (const name of paths.length > 0 ? paths : ['-']) {
    if (name !== '-') yield { name, data: process.files.read(process.path(name)) };
    else yield { name, data: await readAll(() => process.read()) };
  }
}

const linesOf = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/** For programs that read all lines and print others. */
const filter = (change: (lines: string[], options: ReturnType<typeof readOptions>, process: Process) => string[], valued = '', skip = 0): Main => async (process) => {
  const options = readOptions(process, valued);
  let text = '';
  const status = await forEach(process, [options.rest.slice(skip)].flatMap((rest) => (rest.length > 0 ? rest : ['-'])), async (path) => {
    for await (const { data } of inputs(process, [path])) text += decoder.decode(data);
  });
  const lines = change(linesOf(text), options, process);
  if (lines.length > 0) await process.print(`${lines.join('\n')}\n`);
  return status;
};

const print = (make: (process: Process) => string): Main => async (process) => void (await process.print(make(process)));

// --- Users, times and sizes ----------------------------------------------------------------

const nameOf = (process: Process, file: string, id: number) =>
  (process.files.look(file) ? process.files.readText(file) : '').split('\n').map((line) => line.split(':')).find(([, , number]) => number === String(id))?.[0] ?? String(id);
const userName = (process: Process, id: number) => nameOf(process, '/etc/passwd', id);
const groupName = (process: Process, id: number) => nameOf(process, '/etc/group', id);

const TYPE_LETTERS: Record<FileTreeNode['type'], string> = { file: '-', directory: 'd', symlink: 'l', device: 'c', pipe: 'p', socket: 's' };
const TYPE_NAMES: Record<FileTreeNode['type'], string> = { file: 'regular file', directory: 'directory', symlink: 'symbolic link', device: 'character special file', pipe: 'fifo', socket: 'socket' };

function modeText({ type, mode }: FileTreeNode): string {
  const bits = [...'rwxrwxrwx'].map((letter, i) => (mode & (0o400 >> i) ? letter : '-'));
  if (mode & 0o1000) bits[8] = mode & 1 ? 't' : 'T';
  if (mode & 0o2000) bits[5] = mode & 8 ? 's' : 'S';
  if (mode & 0o4000) bits[2] = mode & 64 ? 's' : 'S';
  return TYPE_LETTERS[type] + bits.join('');
}

/** `Dec  2 18:21`, or with the year if it is long ago. */
function listTime(time: number, current: number): string {
  const { monthName, day, clock, year } = parts(time);
  return `${monthName} ${String(Number(day)).padStart(2)} ${Math.abs(current - time) > 180 * 86_400_000 ? ` ${year}` : clock.slice(0, 5)}`;
}

function human(bytes: number): string {
  const units = ['', 'K', 'M', 'G'];
  let at = 0;
  while (bytes >= 1024 && at < 3) [bytes, at] = [bytes / 1024, at + 1];
  return at === 0 ? String(bytes) : `${bytes.toFixed(1)}${units[at]}`;
}

const cpuTime = (time: number) => `${Math.floor(time / 60_000)}:${String(Math.floor(time / 1000) % 60).padStart(2, '0')}`;
const diskSize = (node: FileTreeNode) => (node.type === 'directory' ? 4096 : node.type === 'symlink' ? node.target.length : node.type === 'file' ? node.size : 0);

// --- Files -----------------------------------------------------------------------------------

const ls: Main = async (process) => {
  const { flags, values, rest } = readOptions(process);
  const { files } = process;
  const isLong = flags.has('l') || flags.has('n');
  // BusyBox has colors in a terminal, GNU's program only when it is asked for them.
  const hasColors = process.terminal !== null && (isBusybox(process) || flags.has('color') || values.color === 'auto');
  const paint = (name: string, node: FileTreeNode) => {
    if (!hasColors) return name;
    const code = { directory: '1;34', symlink: '1;36', device: '1;33', pipe: '33', socket: '1;35', file: node.mode & 0o111 ? '1;32' : '' }[node.type];
    return code ? `\x1b[${code}m${name}\x1b[m` : name;
  };
  const show = async (entries: NamedNode[], hasTotal: boolean) => {
    if (flags.has('t')) entries.sort((a, b) => b.node.modified - a.node.modified);
    if (flags.has('S')) entries.sort((a, b) => diskSize(b.node) - diskSize(a.node));
    if (flags.has('r')) entries.reverse();
    if (isLong) {
      const sizes = entries.map(({ node }) => (flags.has('h') ? human(diskSize(node)) : String(diskSize(node))));
      const [user, group, count] = isBusybox(process) ? [8, 8, 5] : [Math.max(0, ...entries.map(({ node }) => userName(process, node.uid).length)), Math.max(0, ...entries.map(({ node }) => groupName(process, node.gid).length)), 2];
      const width = isBusybox(process) ? 9 : Math.max(0, ...sizes.map(({ length }) => length));
      const blocks = entries.reduce((sum, { node }) => sum + Math.ceil(diskSize(node) / 4096) * 4, 0);
      const lines = entries.map(({ name, node }, i) => {
        const links = node.type === 'directory' ? 2 + [...node.entries.values()].filter(({ type }) => type === 'directory').length : 1;
        const owner = `${userName(process, node.uid).padEnd(user)} ${groupName(process, node.gid).padEnd(group)}`;
        return `${modeText(node)} ${String(links).padStart(count)} ${owner} ${sizes[i]!.padStart(width)} ${listTime(node.modified, now(process))} ${paint(name, node)}${node.type === 'symlink' ? ` -> ${node.target}` : ''}`;
      });
      return process.print([...(hasTotal ? [`total ${blocks}`] : []), ...lines].map((line) => `${line}\n`).join(''));
    }
    if (!process.terminal || flags.has('1')) return process.print(entries.map(({ name, node }) => `${paint(name, node)}\n`).join(''));
    const width = Math.max(0, ...entries.map(({ name }) => name.length)) + 2;
    const columns = Math.max(1, Math.floor((process.terminal.size.width || 80) / width));
    const rows = Math.ceil(entries.length / columns);
    const lines = Array.from({ length: rows }, (_, row) => entries.filter((_, i) => i % rows === row).map(({ name, node }) => paint(name, node) + ' '.repeat(width - name.length)).join('').trimEnd());
    await process.print(lines.map((line) => `${line}\n`).join(''));
  };
  const single: NamedNode[] = [];
  const folders: string[] = [];
  const status = await forEach(process, rest.length > 0 ? rest : ['.'], (path) => {
    const node = files.stat(process.path(path), !isLong || path.endsWith('/'));
    if (node.type === 'directory' && !flags.has('d')) folders.push(path);
    else single.push({ name: path, node });
  });
  if (single.length > 0) await show(single, false);
  const listFolder = async (path: string, title: boolean, isFirst: boolean): Promise<void> => {
    const absolute = process.path(path);
    let entries = files.list(absolute).filter(({ name }) => flags.has('a') || flags.has('A') || !name.startsWith('.'));
    if (flags.has('a')) entries = [{ name: '.', node: files.stat(absolute) }, { name: '..', node: files.stat(`${absolute}/..`) }, ...entries];
    if (title) await process.print(`${isFirst ? '' : '\n'}${path}:\n`);
    await show(entries, true);
    if (!flags.has('R')) return;
    for (const { name, node } of entries) if (node.type === 'directory' && name !== '.' && name !== '..') await listFolder(`${path.replace(/\/$/, '')}/${name}`, true, false);
  };
  for (const [i, path] of folders.entries()) await listFolder(path, folders.length > 1 || single.length > 0 || flags.has('R'), i === 0 && single.length === 0);
  return status;
};

const cat: Main = async (process) => {
  const { rest } = readOptions(process);
  return forEach(process, rest.length > 0 ? rest : ['-'], async (path) => {
    if (path !== '-') return process.print(process.files.read(process.path(path)));
    for (let data = await process.read(); data; data = await process.read()) await process.print(data);
  });
};

const mkdir: Main = async (process) => {
  const { flags, rest } = readOptions(process, 'm');
  const { uid, gid } = process.user;
  return forEach(process, rest, (path) => process.files.makeFolder(process.path(path), { parents: flags.has('p'), uid, gid }));
};

const rm: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  return forEach(process, rest, (path) => {
    const full = process.path(path);
    const node = process.files.look(full, false);
    if (!node && flags.has('f')) return;
    const recursive = flags.has('r') || flags.has('R');
    if (node?.type === 'directory' && !recursive) throw new FileError('EISDIR');
    process.files.remove(full, { recursive });
  });
};

const rmdir: Main = async (process) =>
  forEach(process, readOptions(process).rest, (path) => {
    if (process.files.stat(process.path(path), false).type !== 'directory') throw new FileError('ENOTDIR');
    process.files.remove(process.path(path));
  });

/** For `cp`, `mv` and `ln`: the last path is a folder that things go into, or the new name. */
function targetFor(process: Process, path: string, to: string): string {
  const target = process.path(to);
  return process.files.look(target)?.type === 'directory' ? `${target}/${path.replace(/\/+$/, '').split('/').at(-1)}` : target;
}

const cp: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  const to = rest.pop() ?? '';
  const recursive = ['r', 'R', 'a'].some((flag) => flags.has(flag));
  return forEach(process, rest, async (path) => {
    const node = process.files.stat(process.path(path), !recursive);
    if (node.type === 'directory' && !recursive) return void (await process.complain(isBusybox(process) ? `cp: omitting directory '${path}'\n` : `cp: -r not specified; omitting directory '${path}'\n`));
    process.files.put(targetFor(process, path, to), flags.has('a') || flags.has('p') ? node : { ...node, modified: now(process), uid: process.user.uid, gid: process.user.gid });
  });
};

const mv: Main = async (process) => {
  const { rest } = readOptions(process);
  const to = rest.pop() ?? '';
  return forEach(process, rest, (path) => process.files.move(process.path(path), targetFor(process, path, to)));
};

const ln: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  const [target = '', to = target.split('/').at(-1)!] = rest;
  return forEach(process, [to], (path) => {
    const place = targetFor(process, target, path);
    if (process.files.look(place, false) && !flags.has('f')) throw new FileError('EEXIST');
    const attributes = { uid: process.user.uid, gid: process.user.gid, modified: now(process) };
    process.files.put(place, flags.has('s') ? { type: 'symlink', target, mode: 0o777, ...attributes } : process.files.stat(process.path(target)));
  });
};

const touch: Main = async (process) =>
  forEach(process, readOptions(process, 'dtr').rest, (path) => {
    const full = process.path(path);
    if (process.files.look(full)) process.files.change(full, { modified: now(process) });
    else process.files.write(full, '', { uid: process.user.uid, gid: process.user.gid });
  });

const chmod: Main = async (process) => {
  // `-x` is a mode here and no option.
  const paths = process.args.slice(1);
  const isDeep = paths[0] === '-R';
  if (isDeep) paths.shift();
  const mode = paths.shift() ?? '';
  const apply = (old: number): number => {
    if (/^[0-7]+$/.test(mode)) return parseInt(mode, 8);
    for (const [, who = '', sign, what = ''] of mode.matchAll(/([ugoa]*)([-+=])([rwxXst]*)/g)) {
      const bits = (what.includes('r') ? 4 : 0) | (what.includes('w') ? 2 : 0) | (/x/i.test(what) ? 1 : 0);
      const all = ['u', 'g', 'o'].reduce((sum, letter, i) => (who === '' || who.includes(letter) || who.includes('a') ? sum | (bits << (6 - 3 * i)) : sum), 0);
      old = sign === '-' ? old & ~all : old | all;
    }
    return old;
  };
  return eachDeep(process, paths, isDeep, (node) => ({ mode: apply(node.mode) }));
};

const chown: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  const { uid, gid } = process.container.findUser(rest.shift() ?? '');
  return eachDeep(process, rest, flags.has('R'), () => ({ uid, gid }));
};

function eachDeep(process: Process, paths: string[], isDeep: boolean, change: (node: FileTreeNode) => Partial<FileTreeNode>): Promise<number> {
  const visit = (path: string) => {
    const node = process.files.stat(path);
    process.files.change(path, change(node));
    if (isDeep && node.type === 'directory') for (const { name, node: entry } of process.files.list(path)) if (entry.type !== 'symlink') visit(`${path}/${name}`);
  };
  return forEach(process, paths, (path) => visit(process.path(path)));
}

const stat: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'c');
  const format = values.c ?? values.format;
  return forEach(process, rest, async (path) => {
    const node = process.files.stat(process.path(path), flags.has('L'));
    const [mode, seconds] = [(node.mode & 0o7777).toString(8), Math.floor(node.modified / 1000)];
    const [size, user, group] = [diskSize(node), userName(process, node.uid), groupName(process, node.gid)];
    const date = (time: number) => `${new Date(time).toISOString().replace('T', ' ').replace('Z', '000000')} +0000`;
    if (format !== undefined) {
      const type = node.type === 'file' && size === 0 ? 'regular empty file' : TYPE_NAMES[node.type];
      const known: Record<string, string | number> = { s: size, n: path, Y: seconds, X: seconds, Z: seconds, y: date(node.modified), a: mode, A: modeText(node), U: user, G: group, u: node.uid, g: node.gid, F: type, h: 1, i: 1, b: Math.ceil(size / 4096) * 8, '%': '%' };
      return process.print(`${format.replace(/%([a-zA-Z%])/g, (all, letter) => String(known[letter] ?? all))}\n`);
    }
    const access = `(${mode.padStart(4, '0')}/${modeText(node)})  Uid: (${String(node.uid).padStart(5)}/${user.padStart(8)})   Gid: (${String(node.gid).padStart(5)}/${group.padStart(8)})`;
    await process.print(
      `  File: ${node.type === 'symlink' ? `'${path}' -> '${node.target}'` : path}\n  Size: ${String(size).padEnd(10)}\tBlocks: ${String(Math.ceil(size / 4096) * 8).padEnd(10)} IO Block: 4096   ${TYPE_NAMES[node.type]}\nDevice: 0,105\tInode: 1971985     Links: 1\nAccess: ${access}\nAccess: ${date(node.modified)}\nModify: ${date(node.modified)}\nChange: ${date(node.modified)}\n`,
    );
  });
};

const find: Main = async (process) => {
  const args = process.args.slice(1);
  const roots: string[] = [];
  while (args[0] !== undefined && !args[0].startsWith('-')) roots.push(args.shift()!);
  const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const pattern = value('-name') ?? value('-iname');
  const matcher = pattern === undefined ? null : new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`, args.includes('-iname') ? 'i' : '');
  const [type, most, least] = [value('-type'), Number(value('-maxdepth') ?? 99), Number(value('-mindepth') ?? 0)];
  const found: string[] = [];
  const visit = (path: string, node: FileTreeNode, depth: number) => {
    const name = path.replace(/\/+$/, '').split('/').at(-1) ?? '/';
    if (depth >= least && (!matcher || matcher.test(name)) && (!type || TYPE_LETTERS[node.type] === (type === 'f' ? '-' : type))) found.push(path);
    if (node.type !== 'directory' || depth >= most) return;
    for (const { name, node: entry } of process.files.list(process.path(path))) visit(`${path.replace(/\/$/, '')}/${name}`, entry, depth + 1);
  };
  const status = await forEach(process, roots.length > 0 ? roots : ['.'], (path) => visit(path, process.files.stat(process.path(path), false), 0));
  if (args.includes('-delete')) for (const path of found.reverse()) process.files.remove(process.path(path));
  else await process.print(found.map((path) => path + (args.includes('-print0') ? '\0' : '\n')).join(''));
  return status;
};

const du: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'd');
  const depth = flags.has('s') ? 0 : Number(values.d ?? values['max-depth'] ?? 99);
  const show = (size: number) => (flags.has('h') ? human(size) : String(Math.ceil(size / 1024)));
  return forEach(process, rest.length > 0 ? rest : ['.'], async (path) => {
    const lines: string[] = [];
    const visit = (path: string, node: FileTreeNode, level: number) => {
      if (node.type === 'directory') for (const { name, node: entry } of process.files.list(process.path(path))) if (entry.type === 'directory') visit(`${path.replace(/\/$/, '')}/${name}`, entry, level + 1);
      if (level <= depth) lines.push(`${show(sizeOf(node) + 4096)}\t${path}\n`);
    };
    visit(path, process.files.stat(process.path(path)), 0);
    await process.print(lines.join(''));
  });
};

const df: Main = async (process) => {
  const { flags } = readOptions(process);
  const total = 58.8 * 2 ** 30;
  const used = 2.1 * 2 ** 30 + sizeOf(process.files.tree.root);
  const rows = [['overlay', total, used, '/'], ...process.files.mounts.filter(({ name }) => name !== 'proc' && name !== 'sysfs').map(({ name, at }) => (name === 'tmpfs' ? [name, 64 * 2 ** 20, 0, `/${at.join('/')}`] : [name, total, used, `/${at.join('/')}`]))] as [string, number, number, string][];
  const size = (value: number) => (flags.has('h') ? human(value) : String(Math.round(value / 1024)));
  const title = flags.has('h') ? 'Filesystem                Size      Used Available Use% Mounted on' : 'Filesystem           1K-blocks      Used Available Use% Mounted on';
  await process.print(`${title}\n${rows.map(([name, total, used, at]) => `${name.padEnd(20)} ${size(total).padStart(9)} ${size(used).padStart(9)} ${size(total - used).padStart(9)} ${`${Math.ceil((100 * used) / total)}%`.padStart(4)} ${at}\n`).join('')}`);
};

// --- Text ------------------------------------------------------------------------------------

const head: Main = async (process) => {
  const { values, rest } = readOptions(process, 'nc');
  return forEach(process, rest.length > 0 ? rest : ['-'], async (path) => {
    if (rest.length > 1) await process.print(`${path === rest[0] ? '' : '\n'}==> ${path} <==\n`);
    if (path !== '-') {
      const data = process.files.read(process.path(path));
      return process.print(values.c ? data.subarray(0, Number(values.c)) : decoder.decode(data).split(/(?<=\n)/).slice(0, Number(values.n ?? 10)).join(''));
    }
    // It ends as soon as it has enough, so that `yes | head` ends too.
    let text = '';
    const wanted = Number(values.n ?? 10);
    while (text.split('\n').length <= wanted) {
      const data = await process.read();
      if (!data) break;
      text += decoder.decode(data);
    }
    await process.print(values.c ? text.slice(0, Number(values.c)) : text.split(/(?<=\n)/).slice(0, wanted).join(''));
  });
};

const tail: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'nc');
  const wanted = values.n ?? '10';
  const status = await forEach(process, rest.length > 0 ? rest : ['-'], async (path) => {
    for await (const { data } of inputs(process, [path])) {
      const lines = decoder.decode(data).split(/(?<=\n)/).filter(Boolean);
      await process.print((wanted.startsWith('+') ? lines.slice(Number(wanted) - 1) : lines.slice(-Number(wanted) || lines.length)).join(''));
    }
  });
  if (!flags.has('f') && !flags.has('F')) return status;
  const sizes = new Map(rest.map((path) => [path, process.files.look(process.path(path)) ? process.files.read(process.path(path)).length : 0]));
  for (;;) {
    await process.sleep(500);
    for (const [path, size] of sizes) {
      const data = process.files.look(process.path(path)) ? process.files.read(process.path(path)) : new Uint8Array();
      if (data.length > size) await process.print(data.subarray(size));
      sizes.set(path, data.length);
    }
  }
};

const grep: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'eABCm');
  const isFixed = flags.has('F') || process.name === 'fgrep';
  const isExtended = flags.has('E') || flags.has('P') || process.name === 'egrep';
  let pattern = values.e ?? rest.shift() ?? '';
  if (isFixed) pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // In a basic pattern, brackets and bars only have a meaning with a backslash.
  else if (!isExtended) pattern = pattern.replace(/\\?[(){}|+?]/g, (part) => (part.startsWith('\\') ? part.slice(1) : `\\${part}`));
  const matcher = new RegExp(flags.has('w') ? `\\b(?:${pattern})\\b` : flags.has('x') ? `^(?:${pattern})$` : pattern, flags.has('i') ? 'i' : '');
  const names: string[] = [];
  const isDeep = flags.has('r') || flags.has('R');
  const collect = (path: string) => {
    if (!isDeep || path === '-' || process.files.look(process.path(path))?.type !== 'directory') return void names.push(path);
    for (const { name } of process.files.list(process.path(path))) collect(`${path.replace(/\/$/, '')}/${name}`);
  };
  (rest.length > 0 ? rest : [isDeep ? '.' : '-']).forEach(collect);
  let count = 0;
  const status = await forEach(process, names, async (path) => {
    for await (const { data } of inputs(process, [path])) {
      const lines = linesOf(decoder.decode(data)).flatMap((line, i) => (matcher.test(line) !== flags.has('v') ? [[line, i + 1] as const] : []));
      count += lines.length;
      if (flags.has('q')) continue;
      const prefix = names.length > 1 && !flags.has('h') ? `${path}:` : '';
      if (flags.has('l')) await process.print(lines.length > 0 ? `${path}\n` : '');
      else if (flags.has('c')) await process.print(`${prefix}${lines.length}\n`);
      else await process.print(lines.map(([line, number]) => `${prefix}${flags.has('n') ? `${number}:` : ''}${flags.has('o') ? (matcher.exec(line)?.[0] ?? line) : line}\n`).join(''));
    }
  });
  return status ? 2 : count > 0 ? 0 : 1;
};

const wc: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  return forEach(process, rest.length > 0 ? rest : ['-'], async (path) => {
    for await (const { data } of inputs(process, [path])) {
      const text = decoder.decode(data);
      const all: [string, number][] = [['l', text.split('\n').length - 1], ['w', text.split(/\s+/).filter(Boolean).length], ['c', data.length]];
      const wanted = all.filter(([flag]) => flags.has(flag));
      const numbers = (wanted.length > 0 ? wanted : all).map(([, value]) => String(value));
      await process.print(`${numbers.length === 1 ? numbers[0] : numbers.map((number) => number.padStart(9)).join(' ')}${path === '-' ? '' : ` ${path}`}\n`);
    }
  });
};

const sort = filter((lines, { flags, values }) => {
  const key = (line: string) => (values.k ? (line.split(values.t ?? /\s+/)[parseInt(values.k) - 1] ?? '') : line);
  lines.sort((a, b) => (flags.has('n') ? parseFloat(key(a) || '0') - parseFloat(key(b) || '0') : 0) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  if (flags.has('r')) lines.reverse();
  return flags.has('u') ? [...new Set(lines)] : lines;
}, 'kt');

const uniq = filter((lines, { flags }) => {
  const groups: [string, number][] = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (last?.[0] === line) last[1]++;
    else groups.push([line, 1]);
  }
  return groups.map(([line, count]) => (flags.has('c') ? `${String(count).padStart(7)} ${line}` : line));
});

const cut = filter((lines, { values, flags }) => {
  const ranges = (values.f ?? values.c ?? '').split(',').map((range) => range.split('-').map(Number) as [number, number?]);
  const isWanted = (i: number) => ranges.some(([from, to]) => i + 1 >= from && i + 1 <= (to === undefined ? from : to || Infinity));
  return lines.flatMap((line) => {
    if (values.c) return [...line].filter((_, i) => isWanted(i)).join('');
    const delimiter = values.d ?? '\t';
    if (!line.includes(delimiter)) return flags.has('s') ? [] : line;
    return line.split(delimiter).filter((_, i) => isWanted(i)).join(delimiter);
  });
}, 'dfc');

const sed: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'e');
  const script = values.e ?? rest.shift() ?? '';
  const isExtended = flags.has('E') || flags.has('r');
  const steps = script.split(/;(?=\s*(?:\d|\$|\/|s|p|d))|\n/).map((step) => {
    const [, from, to, command = ''] = /^\s*(?:(\d+|\$|\/(?:[^/\\]|\\.)*\/)(?:,(\d+|\$))?)?\s*(.*)$/s.exec(step)!;
    return { from, to, command };
  });
  const change = (text: string) =>
    linesOf(text).flatMap((line, i, all) => {
      const output: string[] = [];
      const isAt = (place: string | undefined) => (place === '$' ? i === all.length - 1 : place?.startsWith('/') ? new RegExp(place.slice(1, -1)).test(line) : Number(place) === i + 1);
      for (const { from, to, command } of steps) {
        if (from !== undefined && !(to === undefined ? isAt(from) : i + 1 >= Number(from) && (to === '$' || i + 1 <= Number(to)))) continue;
        if (command === 'd') return output;
        if (command === 'p') output.push(line);
        const separator = command[0] === 's' ? command[1]! : null;
        if (!separator) continue;
        const [pattern = '', replacement = '', options = ''] = command.slice(2).split(new RegExp(`(?<!\\\\)\\${separator}`));
        const source = isExtended ? pattern : pattern.replace(/\\?[(){}|+?]/g, (part) => (part.startsWith('\\') ? part.slice(1) : `\\${part}`));
        line = line.replace(new RegExp(source, `${options.includes('g') ? 'g' : ''}${options.includes('i') || options.includes('I') ? 'i' : ''}`), (...match) => replacement.replace(/\\([\\/&n])|\\(\d)|&/g, (all, char, group) => (group ? (match[Number(group)] ?? '') : char ? (char === 'n' ? '\n' : char) : all === '&' ? match[0] : all)));
      }
      return flags.has('n') ? output : [...output, line];
    }).map((line) => `${line}\n`).join('');
  return forEach(process, rest.length > 0 ? rest : ['-'], async (path) => {
    for await (const { data } of inputs(process, [path])) {
      const text = change(decoder.decode(data));
      if (flags.has('i')) process.files.write(process.path(path), text);
      else await process.print(text);
    }
  });
};

const tr: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  const expand = (set: string) => [...set.replaceAll('[:upper:]', 'A-Z').replaceAll('[:lower:]', 'a-z').replaceAll('[:digit:]', '0-9').replaceAll('[:space:]', ' \t\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/(.)-(.)/gs, (_, from: string, to: string) => String.fromCharCode(...Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => from.charCodeAt(0) + i)))];
  const [from = [], to = []] = rest.map(expand);
  const text = decoder.decode(await readAll(() => process.read()));
  await process.print([...text].flatMap((char) => {
    const at = from.indexOf(char);
    return at < 0 ? char : flags.has('d') ? [] : (to[Math.min(at, to.length - 1)] ?? char);
  }).join(''));
};

const tee: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  if (!flags.has('a')) for (const path of rest) process.files.write(process.path(path), '');
  for (let data = await process.read(); data; data = await process.read()) {
    for (const path of rest) process.files.write(process.path(path), data, { append: true });
    await process.print(data);
  }
};

const xargs: Main = async (process) => {
  const { values, rest } = readOptions(process, 'nI');
  const words = decoder.decode(await readAll(() => process.read())).split(/\s+/).filter(Boolean);
  const size = values.I ? 1 : Number(values.n ?? 1000);
  let status = 0;
  for (let i = 0; i < words.length; i += size) {
    const some = words.slice(i, i + size);
    const args = rest.length > 0 ? rest : ['echo'];
    status = (await process.wait(process.spawn(values.I ? args.map((arg) => arg.replaceAll(values.I!, some[0]!)) : [...args, ...some]).exit)) || status;
  }
  return status;
};

const checksum = (algorithm: string): Main => async (process) =>
  forEach(process, readOptions(process).rest.concat(process.args.length > 1 ? [] : ['-']), async (path) => {
    for await (const { data } of inputs(process, [path])) {
      const hash = new Uint8Array(await process.wait(crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>)));
      await process.print(`${[...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')}  ${path}\n`);
    }
  });

const base64: Main = async (process) => {
  const { flags, rest } = readOptions(process, 'w');
  const chunks: Uint8Array[] = [];
  for await (const { data } of inputs(process, rest)) chunks.push(data);
  const data = join(chunks);
  if (flags.has('d')) return process.print(Uint8Array.from(atob(decoder.decode(data).replace(/\s/g, '')), (char) => char.charCodeAt(0)));
  await process.print(`${btoa([...data].map((byte) => String.fromCharCode(byte)).join('')).replace(/.{76}(?=.)/g, '$&\n')}\n`);
};

// --- Processes and the machine ---------------------------------------------------------------

const ps: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'o');
  const all = [...process.container.processes.values()];
  const { memory } = process.container.kernel;
  if (values.o) {
    const columns: Record<string, [string, (process: Process) => string]> = {
      pid: ['PID', ({ pid }) => String(pid).padStart(5)], ppid: ['PPID', ({ parent }) => String(parent).padStart(5)], user: ['USER', ({ user }) => user.name.padEnd(8)],
      comm: ['COMMAND', ({ name }) => name.padEnd(15)], args: ['COMMAND', ({ command }) => command], cmd: ['CMD', ({ command }) => command], rss: ['RSS', ({ memoryInUse }) => String(Math.round(memoryInUse / 1024)).padStart(6)],
      vsz: ['VSZ', ({ memoryInUse }) => String(Math.round(memoryInUse / 512)).padStart(6)], time: ['TIME', ({ cpu }) => cpuTime(cpu).padStart(6)], stat: ['STAT', ({ state }) => (state === 'running' ? 'R' : 'S').padEnd(4)],
    };
    const wanted = values.o.split(',').map((name) => columns[name.trim()] ?? [name.toUpperCase(), () => '-'] as [string, () => string]);
    const lines = all.map((other) => wanted.map(([, value]) => value(other)).join(' '));
    return process.print(`${wanted.map(([title, value]) => title.padEnd(all[0] ? value(all[0]).length : 5)).join(' ')}\n${lines.map((line) => `${line}\n`).join('')}`);
  }
  if (isBusybox(process)) return process.print(`PID   USER     TIME  COMMAND\n${all.map(({ pid, user, cpu, command }) => `${String(pid).padStart(5)} ${user.name.padEnd(8).slice(0, 8)} ${cpuTime(cpu).padStart(5)} ${command}\n`).join('')}`);
  const started = (time: number) => parts(time).clock.slice(0, 5);
  if (flags.has('f')) return process.print(`UID          PID    PPID  C STIME TTY          TIME CMD\n${all.map((other) => `${other.user.name.padEnd(8)} ${String(other.pid).padStart(7)} ${String(other.parent).padStart(7)}  0 ${started(other.started)} ${other.terminal ? 'pts/0' : '?    '}    00:0${cpuTime(other.cpu)} ${other.command}\n`).join('')}`);
  if (rest.length > 0 || flags.has('a')) return process.print(`USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\n${all.map((other) => {
    const share = (100 * other.cpu) / Math.max(1000, now(process) - other.started);
    return `${other.user.name.padEnd(8)} ${String(other.pid).padStart(7)} ${share.toFixed(1).padStart(4)} ${((100 * other.memoryInUse) / memory).toFixed(1).padStart(4)} ${String(Math.round(other.memoryInUse / 450)).padStart(6)} ${String(Math.round(other.memoryInUse / 1024)).padStart(5)} ${other.terminal ? 'pts/0' : '?    '}    ${(other.state === 'running' ? 'R' : 'S').padEnd(4)} ${started(other.started)}  ${cpuTime(other.cpu).padStart(5)} ${other.command}\n`;
  }).join('')}`);
  await process.print(`    PID TTY          TIME CMD\n${all.filter(({ terminal }) => terminal === process.terminal).map(({ pid, cpu, name }) => `${String(pid).padStart(7)} ${process.terminal ? 'pts/0' : '?    '}    00:0${cpuTime(cpu)} ${name}\n`).join('')}`);
};

const top: Main = async (process) => {
  const { kernel } = process.container;
  const before = new Map([...process.container.processes.values()].map((other) => [other, other.cpu]));
  await process.sleep(400);
  const all = [...process.container.processes.values()].map((other) => ({ other, share: Math.min(100, (other.cpu - (before.get(other) ?? other.cpu)) / 4) })).sort((a, b) => b.share - a.share);
  const kilobytes = (bytes: number) => `${Math.round(bytes / 1024)}K`;
  const busy = Math.min(100, all.reduce((sum, { share }) => sum + share, 0) / kernel.cpus);
  await process.print(
    `Mem: ${kilobytes(kernel.memoryInUse)} used, ${kilobytes(kernel.memory - kernel.memoryInUse)} free, 0K shrd, 0K buff, 0K cached\nCPU: ${busy.toFixed(0).padStart(3)}% usr   0% sys   0% nic ${(100 - busy).toFixed(0).padStart(3)}% idle   0% io   0% irq   0% sirq\nLoad average: 0.08 0.03 0.01 1/${process.container.processes.size} ${process.pid}\n  PID  PPID USER     STAT   VSZ %VSZ CPU %CPU COMMAND\n${all.map(({ other, share }) => `${String(other.pid).padStart(5)} ${String(other.parent).padStart(5)} ${other.user.name.padEnd(8)} ${(other.state === 'running' ? 'R' : 'S').padEnd(4)} ${String(Math.round(other.memoryInUse / 512)).padStart(6)} ${((200 * other.memoryInUse) / kernel.memory).toFixed(0).padStart(3)}%   0 ${share.toFixed(0).padStart(3)}% ${other.command}\n`).join('')}`,
  );
};

const free = print((process) => {
  const { flags } = readOptions(process);
  const { memory, memoryInUse } = process.container.kernel;
  const size = (bytes: number) => String(Math.round(bytes / (flags.has('m') ? 2 ** 20 : 1024))).padStart(11);
  const cached = 180 * 2 ** 20;
  return `              total        used        free      shared  buff/cache   available\nMem:    ${size(memory)} ${size(memoryInUse)} ${size(memory - memoryInUse - cached)} ${size(0)} ${size(cached)} ${size(memory - memoryInUse)}\nSwap:   ${size(0)} ${size(0)} ${size(0)}\n`;
});

const uname = print((process) => {
  const { flags } = readOptions(process);
  const all: [string, string][] = [['s', 'Linux'], ['n', process.container.spec.hostname], ['r', KERNEL_VERSION], ['v', '#1 SMP'], ['m', 'aarch64'], ['o', isBusybox(process) ? 'Linux' : 'GNU/Linux']];
  const wanted = all.filter(([flag]) => flags.has('a') || flags.has(flag));
  return `${(wanted.length > 0 ? wanted : all.slice(0, 1)).map(([, value]) => value).join(' ')}\n`;
});

const id: Main = async (process) => {
  const { flags, rest } = readOptions(process);
  const { uid, gid, name } = rest[0] ? process.container.findUser(rest[0]) : process.user;
  if (flags.has('u')) return process.print(`${flags.has('n') ? name : uid}\n`);
  if (flags.has('g')) return process.print(`${flags.has('n') ? groupName(process, gid) : gid}\n`);
  await process.print(`uid=${uid}(${name}) gid=${gid}(${groupName(process, gid)}) groups=${gid}(${groupName(process, gid)})\n`);
};

const date = print((process) => {
  const { rest, values } = readOptions(process, 'd');
  const time = values.d?.startsWith('@') ? Number(values.d.slice(1)) * 1000 : now(process);
  const { dayName, monthName, day, clock, year, month, milliseconds } = parts(time);
  const format = rest.find((arg) => arg.startsWith('+'))?.slice(1);
  if (format === undefined) return `${dayName} ${monthName} ${day.replace(/^0/, ' ')} ${clock} UTC ${year}\n`;
  const [hour = '', minute = '', second = ''] = clock.split(':');
  const known: Record<string, string> = { Y: year, m: month, d: day, H: hour, M: minute, S: second, s: String(Math.floor(time / 1000)), N: `${milliseconds}000000`, F: `${year}-${month}-${day}`, T: clock, a: dayName, b: monthName, Z: 'UTC', z: '+0000', '%': '%' };
  return `${format.replace(/%([a-zA-Z%])/g, (all, letter) => known[letter] ?? all)}\n`;
});

const sleep: Main = async (process) => {
  const factor: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };
  const text = process.args[1] ?? '';
  const [, number, unit = 's'] = /^(\d*\.?\d+)([smhd]?)$/.exec(text) ?? [];
  if (text !== 'infinity' && number === undefined) {
    await process.complain(isBusybox(process) ? `sleep: invalid number '${text}'\n` : `sleep: invalid time interval '${text}'\n`);
    return 1;
  }
  await (number === undefined ? process.exit : process.sleep(Number(number) * (factor[unit || 's'] ?? 1) * 1000));
  return 0;
};

const which: Main = async (process) => {
  let status = 0;
  for (const name of process.args.slice(1).filter((arg) => !arg.startsWith('-'))) {
    const path = findInPath(process, name);
    if (path) await process.print(`${path}\n`);
    else status = 1;
  }
  return status;
};

const env: Main = async (process) => {
  const args = process.args.slice(1);
  while (/^[A-Za-z_]\w*=/.test(args[0] ?? '')) {
    const [name = '', value = ''] = args.shift()!.split(/=(.*)/s);
    process.env[name] = value;
  }
  if (args.length > 0) return process.exec(args);
  await process.print(Object.entries(process.env).map(([name, value]) => `${name}=${value}\n`).join(''));
};

const printenv: Main = async (process) => {
  const [name] = process.args.slice(1);
  if (name === undefined) return env(process);
  if (!(name in process.env)) return 1;
  await process.print(`${process.env[name]}\n`);
};

// --- Network ---------------------------------------------------------------------------------

interface Target {
  host: string;
  port: number;
  path: string;
}

const readUrl = (url: string): Target => {
  const { hostname, port, pathname, search } = new URL(/^\w+:\/\//.test(url) ? url : `http://${url}`);
  return { host: hostname, port: Number(port || (url.startsWith('https:') ? 443 : 80)), path: pathname + search };
};

const wget: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'OTtU');
  const [url = ''] = rest;
  const quiet = flags.has('q');
  const say = (text: string) => (quiet ? Promise.resolve() : process.complain(text));
  let target = readUrl(url);
  try {
    for (let redirects = 0; ; redirects++) {
      const { host, port, path } = target;
      const address = await process.lookup(host);
      await say(`Connecting to ${host}${port === 80 ? '' : `:${port}`} (${address}:${port})\n`);
      const body = values['post-data'];
      const answer = await fetchOnce(process, address, port, { method: body === undefined ? 'GET' : 'POST', target: path, headers: [['Host', port === 80 ? host : `${host}:${port}`], ['User-Agent', 'Wget'], ['Connection', 'close']], body: body === undefined ? undefined : encoder.encode(body) });
      const location = headerOf(answer.headers, 'location');
      if (answer.status >= 300 && answer.status < 400 && location && redirects < 5) {
        answer.close();
        target = readUrl(new URL(location, `http://${host}:${port}${path}`).href);
        continue;
      }
      if (answer.status >= 400) {
        answer.close();
        await process.complain(`wget: server returned error: HTTP/1.1 ${answer.status} ${{ 404: 'Not Found', 502: 'Bad Gateway', 500: 'Internal Server Error', 403: 'Forbidden' }[answer.status] ?? ''}\n`);
        return 1;
      }
      if (flags.has('spider')) return answer.close(), void (await say('remote file exists\n'));
      const name = values.O ?? (path.replace(/\?.*$/, '').split('/').at(-1) || 'index.html');
      if (name !== '-') await say(`saving to '${name}'\n`);
      const data = await readAll(answer.read);
      answer.close();
      if (name === '-') await process.print(data);
      else process.files.write(process.path(name), data, { uid: process.user.uid, gid: process.user.gid });
      await say(`${(name === '-' ? '-' : name).padEnd(20).slice(0, 20)} 100% |${'*'.repeat(32)}| ${String(data.length).padStart(5)}  0:00:00 ETA\n${name === '-' ? 'written to stdout' : `'${name}' saved`}\n`);
      return 0;
    }
  } catch (error) {
    if (process.hasEnded) throw error;
    await process.complain(error instanceof LookupError ? `wget: bad address '${/^(?:\w+:\/\/)?([^/]*)/.exec(url)?.[1]}'\n` : `wget: can't connect to remote host${isBusybox(process) ? '' : ` (${target.host})`}: Connection refused\n`);
    return 1;
  }
};

const curl: Main = async (process) => {
  const { flags, values, rest } = readOptions(process, 'oXdHwmAu');
  const headers: HeaderList = [];
  // `-H` can be there several times.
  process.args.forEach((arg, i) => {
    if (arg !== '-H' && arg !== '--header') return;
    const [name = '', value = ''] = (process.args[i + 1] ?? '').split(/:(.*)/s);
    headers.push([name, value.trim()]);
  });
  const urls = rest.filter((arg) => !headers.some(([name]) => arg.startsWith(`${name}:`)));
  const target = readUrl(urls[0] ?? '');
  const isSilent = flags.has('s') || flags.has('silent');
  const fail = async (code: number, text: string) => {
    if (!isSilent || flags.has('S') || flags.has('show-error')) await process.complain(`curl: (${code}) ${text}\n`);
    return code;
  };
  try {
    const { host, port, path } = target;
    const data = values.d ?? values.data;
    const isHead = flags.has('I') || flags.has('head');
    const all: HeaderList = [['Host', port === 80 ? host : `${host}:${port}`], ['User-Agent', `curl/${process.env.CURL_VERSION ?? '8.23.0'}`], ['Accept', '*/*'], ...headers];
    if (data !== undefined && headerOf(all, 'content-type') === undefined) all.push(['Content-Type', 'application/x-www-form-urlencoded']);
    const answer = await fetchOnce(process, host, port, { method: values.X ?? (isHead ? 'HEAD' : data === undefined ? 'GET' : 'POST'), target: path, headers: all, body: data === undefined ? undefined : encoder.encode(data) });
    if ((flags.has('f') || flags.has('fail')) && answer.status >= 400) {
      answer.close();
      return fail(22, `The requested URL returned error: ${answer.status}`);
    }
    if (isHead || flags.has('i')) await process.print(`HTTP/1.1 ${answer.status} OK\r\n${answer.headers.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`);
    const kept: Uint8Array[] = [];
    // Piece by piece, so that a stream of events shows up at once.
    for (let piece = await answer.read(); piece; piece = await answer.read()) {
      if (values.o === undefined) await process.print(piece);
      else kept.push(piece);
    }
    answer.close();
    if (values.o !== undefined && values.o !== '/dev/null') process.files.write(process.path(values.o), join(kept.length > 0 ? kept : [new Uint8Array()]));
    if (values.w !== undefined) await process.print(values.w.replaceAll('%{http_code}', String(answer.status)).replaceAll('\\n', '\n'));
    return 0;
  } catch (error) {
    if (process.hasEnded) throw error;
    return error instanceof LookupError ? fail(6, `Could not resolve host: ${target.host}`) : fail(7, `Failed to connect to ${target.host} port ${target.port} after 0 ms: Could not connect to server`);
  }
};

const nslookup: Main = async (process) => {
  const name = process.args.slice(1).find((arg) => !arg.startsWith('-')) ?? '';
  await process.print('Server:\t\t127.0.0.11\nAddress:\t127.0.0.11:53\n\n');
  const found = process.container.kernel.network.resolve(process.container.id, name);
  if (found.length > 0) return process.print(`Non-authoritative answer:\n${found.map((address) => `Name:\t${name}\nAddress: ${address}\n`).join('')}\n`);
  await process.print(`** server can't find ${name}: NXDOMAIN\n\n`);
  return 1;
};

const getent: Main = async (process) => {
  const [kind = '', name = ''] = process.args.slice(1);
  if (kind === 'hosts' || kind === 'ahosts') {
    try {
      await process.print(`${(await process.lookup(name)).padEnd(15)} ${name}\n`);
      return 0;
    } catch {
      return 2;
    }
  }
  const lines = process.files.look(`/etc/${kind}`) ? process.files.readText(`/etc/${kind}`).split('\n').filter((line) => line.startsWith(`${name}:`)) : [];
  await process.print(lines.map((line) => `${line}\n`).join(''));
  return lines.length > 0 ? 0 : 2;
};

const ping: Main = async (process) => {
  const { values, rest } = readOptions(process, 'cWiw');
  const [host = ''] = rest;
  const { network, random } = process.container.kernel;
  let address: string;
  try {
    address = await process.lookup(host);
  } catch {
    await process.complain(`ping: bad address '${host}'\n`);
    return 1;
  }
  const isThere = network.containerAt(process.container.id, address) !== null;
  await process.print(`PING ${host} (${address}): 56 data bytes\n`);
  const times: number[] = [];
  let sent = 0;
  const interrupted = Promise.withResolvers<null>();
  process.on(['INT'], () => interrupted.resolve(null));
  let isOver = false;
  void interrupted.promise.then(() => (isOver = true));
  while (!isOver && sent < Number(values.c ?? Infinity)) {
    if (sent > 0) await process.wait(Promise.race([process.sleep(1000), interrupted.promise]));
    if (isOver) break;
    if (isThere) {
      const time = random.between(0.05, 0.14);
      times.push(time);
      await process.print(`64 bytes from ${address}: seq=${sent} ttl=64 time=${time.toFixed(3)} ms\n`);
    }
    sent++;
  }
  const average = times.reduce((sum, time) => sum + time, 0) / times.length;
  await process.print(`\n--- ${host} ping statistics ---\n${sent} packets transmitted, ${times.length} packets received, ${Math.round(100 - (100 * times.length) / sent)}% packet loss\n${times.length > 0 ? `round-trip min/avg/max = ${Math.min(...times).toFixed(3)}/${average.toFixed(3)}/${Math.max(...times).toFixed(3)} ms\n` : ''}`);
  return times.length > 0 ? 0 : 1;
};

const netstat = print((process) => {
  const { id, kernel } = process.container;
  const rows: string[] = [];
  for (const { pid, name, listening } of process.container.processes.values()) for (const { address, port } of listening) rows.push(['tcp        0      0', `${address}:${port}`.padEnd(23), '0.0.0.0:*'.padEnd(23), 'LISTEN'.padEnd(11), `${pid}/${name}`].join(' '));
  for (const { protocol, client, server } of kernel.connections.values()) {
    if (protocol !== 'tcp') continue;
    for (const [here, there] of [[client, server], [server, client]] as const) if (here.container === id) rows.push(['tcp        0      0', `${here.address}:${here.port}`.padEnd(23), `${there.address}:${there.port}`.padEnd(23), 'ESTABLISHED', `${here.pid}/${process.container.processes.get(here.pid ?? 0)?.name ?? '-'}`].join(' '));
  }
  return `Active Internet connections (servers and established)\nProto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name    \n${rows.map((row) => `${row}\n`).join('')}`;
});

// ---------------------------------------------------------------------------------------------

/** A builtin of the shell that also exists as a program. */
const builtin = (name: string): Main => async (process) => BUILTINS[name]!({ process } as Parameters<(typeof BUILTINS)[string]>[0], process.args, process);

export const TOOLS: Record<string, Main> = {
  '[': builtin('['), base64, cat, chmod, chown, cp, curl, cut, date, df, du, echo: builtin('echo'), egrep: grep, env, false: async () => 1, fgrep: grep, find, free, getent, grep, head, id, kill: builtin('kill'), ln, ls, mkdir, mv, netstat, nslookup, ping, printenv, printf: builtin('printf'), ps, pwd: builtin('pwd'), rm, rmdir, sed, sleep, sort, stat, tail, tee, test: builtin('test'), top, touch, tr, true: async () => 0, uname, uniq, wc, wget, which, xargs,
  basename: print(({ args }) => `${(args[1] ?? '').replace(/(.)\/+$/, '$1').replace(/^.*\/(?=.)/s, '').replace(new RegExp(`(?<=.)${(args[2] ?? '').replace(/\W/g, '\\$&')}$`), '')}\n`),
  clear: print(() => '\x1b[H\x1b[J'),
  dirname: print(({ args }) => {
    const path = (args[1] === '--' ? args[2] : args[1]) ?? '';
    return `${/^\/[^/]*\/*$/.test(path) ? '/' : path.includes('/') ? path.replace(/\/+[^/]*\/*$/, '') || '/' : '.'}\n`;
  }),
  hostname: print((process) => (process.args[1] === '-i' ? `${process.container.spec.networks[0]?.address ?? '127.0.0.1'}\n` : `${process.container.spec.hostname}\n`)),
  mount: print(({ files }) => ['overlay on / type overlay (rw,relatime)', ...files.mounts.map(({ name, at, readOnly }) => `${name} on /${at.join('/')} type ${name.startsWith('/dev') ? 'ext4' : name} (${readOnly ? 'ro' : 'rw'},relatime)`)].map((line) => `${line}\n`).join('')),
  nproc: print(({ container }) => `${container.kernel.cpus}\n`),
  readlink: async (process) => {
    const { flags, rest } = readOptions(process);
    const node = process.files.look(process.path(rest[0] ?? ''), false);
    if (flags.has('f')) return process.print(`${process.files.real(process.path(rest[0] ?? ''))}\n`);
    if (node?.type !== 'symlink') return 1;
    await process.print(`${node.target}\n`);
  },
  realpath: async (process) => forEach(process, readOptions(process).rest, (path) => (process.files.stat(process.path(path)), process.print(`${process.files.real(process.path(path))}\n`))),
  seq: print(({ args }) => {
    const numbers = args.slice(1).map(Number);
    const [from, step, to] = numbers.length === 1 ? [1, 1, numbers[0]!] : numbers.length === 2 ? [numbers[0]!, 1, numbers[1]!] : [numbers[0]!, numbers[1]!, numbers[2]!];
    return Array.from({ length: Math.max(0, Math.floor((to - from) / step) + 1) }, (_, i) => `${from + i * step}\n`).join('');
  }),
  sha1sum: checksum('SHA-1'),
  sha256sum: checksum('SHA-256'),
  sha512sum: checksum('SHA-512'),
  tac: filter((lines) => lines.reverse()),
  tty: async (process) => {
    await process.print(process.terminal ? '/dev/pts/0\n' : 'not a tty\n');
    return process.terminal ? 0 : 1;
  },
  uptime: print((process) => {
    const minutes = Math.floor((now(process) - process.container.kernel.started) / 60_000);
    return ` ${parts(now(process)).clock} up ${minutes >= 60 ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}` : `${minutes} min`},  0 users,  load average: 0.08, 0.03, 0.01\n`;
  }),
  usleep: async (process) => process.sleep(Number(process.args[1] ?? 0) / 1000),
  whoami: print(({ user }) => `${user.name}\n`),
  yes: async (process) => {
    const text = `${process.args.slice(1).join(' ') || 'y'}\n`.repeat(512);
    for (;;) {
      await process.print(text);
      await process.work(5);
    }
  },
};
