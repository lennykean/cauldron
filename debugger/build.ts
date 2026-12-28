// Puts together what debuggers need in a container: the folder `debug` of Cauldron's tools, /opt/cauldron/debug.
//
//   node debugger/build.ts
//
// Prints the folder that has it. cli/tools/build.ts takes it from there.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type Entry, writeTar } from '../cli/tools/archive.ts';
import { cacheDir } from '../tools/cache.ts';

/** debugpy without compiled parts. Those are only faster in old versions of Python. */
const debugpy = {
  file: 'debugpy-1.8.23-py2.py3-none-any.whl',
  address: 'https://files.pythonhosted.org/packages/04/90/727107de3bd0293183e511ef2dd89b2997b115593dfb8b0f58307f2ef11c',
  checksum: '3de923cdca73124a59f380cef34fbfd7c04d1b9640128247551959f85a9c9813',
};

/**
 * What no program needs that somebody debugs: debugpy's own adapter and launcher, whose work is done in the page, and
 * the tools for its authors and for Windows. The package has twice as much of these as of the rest.
 */
const isUnused = (path: string) =>
  /^debugpy\/(adapter|launcher|_vendored\/pydevd\/(_pydev_runfiles|pydevd_attach_to_process|pydev_sitecustomize))\/(?!__init__\.py$)/.test(path) ||
  /\/(setup_pydevd_cython|pydev_app_engine_debug_startup|pydev_coverage)\.py$/.test(path);

export async function buildDebugger(outDir = join(import.meta.dirname, 'dist')): Promise<string> {
  rmSync(outDir, { recursive: true, force: true });
  for (const part of ['js', 'python']) cpSync(join(import.meta.dirname, part), join(outDir, 'debug', part), { recursive: true });
  const wheel = mkdtempSync(join(tmpdir(), 'debugpy-'));
  try {
    unpack(await download(debugpy), wheel);
    for (const path of readdirSync(wheel, { recursive: true, encoding: 'utf8' })) {
      const isWanted = path.endsWith('.py') && !isUnused(path);
      if (isWanted || /^debugpy\/ThirdPartyNotices|\/LICENSE$/.test(path)) cpSync(join(wheel, path), join(outDir, 'debug/python', path.replace(/^debugpy-.*\//, 'debugpy/')));
    }
  } finally {
    rmSync(wheel, { recursive: true, force: true });
  }
  return outDir;
}

/** The Python part as an archive, for ../extension/debugging. It is brought into a container when somebody debugs there. */
export async function packPython(file: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'debugger-'));
  try {
    await buildDebugger(folder);
    writePythonArchive(join(folder, 'debug/python'), file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Keep the build machine's account, permissions and timestamps out of the shipped archive. */
export function writePythonArchive(folder: string, file: string): void {
  const entries: Entry[] = [{ path: '.', mode: 0o755 }];
  for (const item of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const source = join(item.parentPath, item.name);
    const path = './' + relative(folder, source).split(sep).join('/');
    if (item.isDirectory()) entries.push({ path, mode: 0o755 });
    else if (item.isFile()) entries.push({ path, mode: 0o644, content: readFileSync(source) });
    else throw new Error(`Unexpected file type in the debugger: ${path}`);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  writeFileSync(file, gzipSync(writeTar(entries)));
}

async function download({ file, address, checksum }: typeof debugpy): Promise<string> {
  const path = join(cacheDir, 'debug', 'downloads', file);
  if (!existsSync(path)) {
    const response = await fetch(`${address}/${file}`);
    if (!response.ok) throw new Error(`${response.status} ${response.url}`);
    mkdirSync(dirname(path), { recursive: true });
    // Under another name until it is complete, because several builds can run at once.
    writeFileSync(`${path}.${process.pid}`, new Uint8Array(await response.arrayBuffer()));
    renameSync(`${path}.${process.pid}`, path);
  }
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== checksum) throw new Error(`${path} does not have the right checksum`);
  return path;
}

/** A wheel is a zip file. */
function unpack(archive: string, folder: string): void {
  // The `tar` of macOS and Windows also unpacks zip files. That of Linux does not.
  if (process.platform === 'linux') execFileSync('unzip', ['-q', archive, '-d', folder]);
  else execFileSync('tar', ['-xf', archive, '-C', folder]);
}

if (import.meta.main) console.log(await buildDebugger());
