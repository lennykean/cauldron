// Builds the image cauldron/tools: the folder /opt/cauldron with the tools that Cauldron brings
// into dev environments. The same input makes the same bytes.
//
//   node cli/tools/build.ts
//
// dist/tools.json and dist/tools.tar are the config and the only layer. machine/build.ts takes
// them, so that the engine has the image without a download. dist/image.tar has both, for
// `docker load`. The terminal's image has the same layer, with another one on top.
//
// With BUSYBOX=FOLDER, try the WebAssembly programs of kernel/busybox instead.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { buildImage, Files } from './image.ts';

export const NAME = 'cauldron/tools:latest';
export const FOLDER = 'opt/cauldron';

const here = import.meta.dirname;
const root = resolve(here, '../..');

/** OpenSSH, sqlite3 and Vim. */
export const LINUX = ['node', 'cli/tools/linux/programs.ts'];

/**
 * What other parts of the project put into the folder: commands that build something in the same
 * shape, if it has changed, and print where it is.
 */
const PARTS = [LINUX, ['sh', 'cli/tools/git/programs.sh'], ['sh', 'cli/tools/curl/programs.sh'], ['sh', 'cli/tools/less/programs.sh'], ['node', 'debugger/build.ts']];

/** Our small programs, which are one file. */
const PROGRAMS = {
  'bin/code': '../libexec/cauldron-tools',
  'bin/xdg-open': '../libexec/cauldron-tools',
  'libexec/askpass': 'cauldron-tools',
  'libexec/calls': 'cauldron-tools',
  'libexec/editor-link': 'cauldron-tools',
  'libexec/init': 'cauldron-tools',
  'libexec/node': 'cauldron-tools',
  'libexec/tell-editor': 'cauldron-tools',
  // An image can have one of its own, for a desktop that is not there. Terminals find ours first.
  'starters/xdg-open': '../libexec/cauldron-tools',
};

const run = ([command, ...args]: string[]) =>
  execFileSync(command!, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 2] }).trim();

/** Builds a Rust program for wosix, unless another worktree has built the same before. */
function buildProgram(folder: string, name: string, sources: string[]): Uint8Array {
  const program = `cli/tools/dist/${name}.wasm`;
  const command = ['kernel/rust-std/build.sh', folder, program];
  const from = [`${folder}/Cargo.toml`, `${folder}/Cargo.lock`, `${folder}/src`, ...sources, 'kernel/rust-std', 'kernel/libc', 'kernel/wosix'];
  execFileSync(process.execPath, ['tools/reuse.ts', name, '--from', ...from, '--to', program, '--', ...command], { cwd: root, stdio: ['ignore', 2, 2] });
  return readFileSync(`${root}/${program}`);
}

export const buildCommand = (): Uint8Array => buildProgram('cli', 'cauldron', ['core/Cargo.toml', 'core/crates/api']);
export const buildPrograms = (): Uint8Array => buildProgram('cli/tools/programs', 'cauldron-tools', []);

export interface Programs {
  cauldron: Uint8Array;
  tools: Uint8Array;
}

/** BusyBox, and where Alpine has links to it. Only the wosix build has a separate shell. */
export function busybox(): { tools: Uint8Array; shell?: Uint8Array; links: string[] } {
  const wasm = process.env.BUSYBOX;
  const folder = 'cli/tools/dist/busybox';
  if (!wasm) {
    const from = ['kernel/busybox', 'kernel/libc/VERSION', 'cli/tools/linux', 'cli/tools/archive.ts', 'tools/cache.ts'];
    const args = ['tools/reuse.ts', 'linux-busybox', '--from', ...from, '--to', folder, '--', process.execPath, 'cli/tools/linux/busybox.ts'];
    execFileSync(process.execPath, args, { cwd: root, stdio: ['ignore', 2, 2] });
  }
  const path = wasm ? `${wasm}/busybox.wasm` : `${root}/${folder}/busybox`;
  const links = readFileSync(`${path}.links`, 'utf8').trim().split('\n');
  return { tools: readFileSync(path), shell: wasm ? readFileSync(`${wasm}/sh.wasm`) : undefined, links };
}

/** Everything that is in the folder. Tests leave the parts out. */
export function toolFiles({ cauldron, tools }: Programs, parts: string[][] = []): Files {
  const files = new Files();
  const add = (path: string, rest: { content: Uint8Array } | { link: string }) => files.add(`${FOLDER}/${path}`, rest);

  const { tools: busyboxTools, shell, links } = busybox();
  for (const link of links) add(`bin/${basename(link)}`, { link: 'busybox' });
  add('bin/busybox', { content: busyboxTools });
  add('bin/ash', shell ? { content: shell } : { link: 'busybox' });
  add('bin/sh', { link: 'ash' });

  add('bin/cauldron', { content: cauldron });
  add('bin/docker', { link: 'cauldron' });
  add('bin/docker-compose', { link: 'cauldron' });
  add('libexec/cauldron-tools', { content: tools });
  for (const [path, link] of Object.entries(PROGRAMS)) add(path, { link });

  // Agents have a volume of their own, which is mounted here.
  files.add(`${FOLDER}/agents`);
  files.addFolder(`${here}/files`, FOLDER);
  for (const part of parts) files.addFolder(resolve(root, run(part)), FOLDER);
  return files;
}

/** Builds all programs. */
export function buildTools(): Files {
  mkdirSync(`${here}/dist`, { recursive: true });
  return toolFiles({ cauldron: buildCommand(), tools: buildPrograms() }, PARTS);
}

if (import.meta.main) {
  const dist = `${here}/dist`;
  const layer = buildTools().layer();
  const labels = {
    'cauldron.own': 'cauldron/tools',
    'org.opencontainers.image.title': "Cauldron's tools",
    'org.opencontainers.image.description': 'The folder /opt/cauldron of dev environments',
  };
  const { id, config, archive } = buildImage(NAME, [layer], { Env: [`PATH=/${FOLDER}/bin`], Cmd: ['sh'], Labels: labels }, 'cli/tools/build.ts');
  writeFileSync(`${dist}/tools.json`, config);
  writeFileSync(`${dist}/tools.tar`, layer);
  writeFileSync(`${dist}/image.tar`, archive);
  console.log(`${NAME} ${id}, ${(layer.length / 1e6).toFixed(1)} MB`);
}
