// BusyBox for the terminal and /opt/cauldron. The emulator keeps a Linux process's
// stack in its memory, so a checkpoint can keep a shell in the middle of a command.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { writeTar } from '../archive.ts';
import { download, inAlpine } from './programs.ts';

const kernel = join(import.meta.dirname, '../../../kernel');

/** Use the same pinned sources as the kernel's WebAssembly builds. */
async function source(folder: string) {
  const version = readFileSync(join(kernel, folder, 'VERSION'), 'utf8');
  const url = version.match(/^url=(.+)$/m)![1]!;
  const sha256 = version.match(/^sha256=([a-f0-9]{64})$/m)![1]!;
  return { path: basename(url), content: await download(url, sha256) };
}

function compile(input: Buffer): Buffer {
  const script = readFileSync(join(import.meta.dirname, 'busybox.sh'), 'utf8');
  if (process.platform !== 'linux') return inAlpine(script, input);
  // Linux builders can use the host compiler without a Docker daemon.
  const cwd = mkdtempSync(join(tmpdir(), 'cauldron-busybox-'));
  try {
    return execFileSync('sh', ['-c', script], { cwd, input, stdio: ['pipe', 'pipe', 2], maxBuffer: 8 << 20 });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const files: { path: string; content: Uint8Array }[] = [
  'tools.config', 'shell.config',
  'patches/0002-completion-by-programs.patch', 'patches/0005-wget-through-scry.patch',
  'patches/0006-wget-accept.patch', 'patches/0007-no-question-after-the-prompt.patch',
].map((file) => ({ path: basename(file), content: readFileSync(join(kernel, 'busybox', file)) }));
files.push(await source('busybox'));
if (process.platform === 'linux') files.push(await source('libc'));
const archive = compile(writeTar(files.map((file) => ({ ...file, mode: 0o644 }))));
const folder = join(import.meta.dirname, '../dist/busybox');
mkdirSync(folder, { recursive: true });
execFileSync('tar', ['-xf', '-', '-C', folder, 'busybox', 'busybox.links'], { input: archive });
