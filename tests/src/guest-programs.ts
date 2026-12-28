// Compiles the programs of the suite `guest` in the VM: for two architectures, and in three
// ways to link. Everything is kept in `.cache`, under names that say what it was made from.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { addImage, build, getImage, hash } from './images.ts';
import { cacheFolder, testsFolder } from './paths.ts';
import { run } from './processes.ts';
import { withSlot } from './slots.ts';
import type { Architecture } from './types.ts';

export const folder = join(testsFolder, 'guest');
const binaries = join(cacheFolder, 'guest');

export interface Variant {
  name: string;
  platform: Architecture;
  /** One of the images of `guest/Dockerfile`. */
  compiler: string;
  flags: string[];
}

const flags = ['-std=gnu23', '-O2', '-Wall', '-Wextra', '-Wno-unused-result', '-Wno-nonnull', '-pthread'];

/** The first one is the most important. What the others print is only stored if it differs. */
export const variants: Variant[] = (['arm64', 'amd64'] as const).flatMap((platform) => [
  { name: `${platform}-static`, platform, compiler: `musl-${platform}`, flags: [...flags, '-static'] },
  { name: `${platform}-musl`, platform, compiler: `musl-${platform}`, flags },
  { name: `${platform}-glibc`, platform, compiler: `glibc-${platform}`, flags },
]);

const texts = new Map<string, string>();

/** A file of this folder. Reads it only once, so that nothing changes while programs are compiled. */
function read(name: string): string {
  const text = texts.get(name) ?? readFileSync(join(folder, name), 'utf8');
  texts.set(name, text);
  return text;
}

const source = (program: string): string => read(`${program}.c`);

/** Settings are comments in the first lines of a program: `// limit: 30`, `// user: 1000`. */
export function setting(program: string, name: string): string | undefined {
  return new RegExp(`^// ${name}: (.*)$`, 'm').exec(source(program).split('\n', 15).join('\n'))?.[1].trim();
}

export const allPrograms = readdirSync(folder).filter((name) => name.endsWith('.c')).map((name) => name.slice(0, -2)).sort();

/** `// only: glibc` or `// only: arm64-static arm64-musl` leaves out all other variants. */
export function programsFor(variant: Variant): string[] {
  return allPrograms.filter((program) => {
    const only = setting(program, 'only')?.split(' ');
    return !only || only.some((name) => variant.name.includes(name));
  });
}

/** The texts of all headers of ours that a file includes, directly or not. */
function headersOf(text: string, found = new Map<string, string>()): Map<string, string> {
  for (const [, name] of text.matchAll(/^#include "([^"]+)"/gm)) {
    if (found.has(name)) continue;
    const header = read(name);
    found.set(name, header);
    headersOf(header, found);
  }
  return found;
}

const dockerfile = read('Dockerfile');

/** A stage of `guest/Dockerfile`, as an image. */
async function stage(name: string, platform: Architecture): Promise<string> {
  const reference = `cauldron-tests/guest-${name}:${hash(dockerfile)}`;
  await build(reference, platform, ['--target', name, folder]);
  return reference;
}

/** The path of a compiled program on this PC, whether it exists or not. */
export function compiled(variant: Variant, program: string): string {
  const text = source(program);
  const key = hash(dockerfile, ...headersOf(text).values(), text, variant.name, ...variant.flags);
  return join(binaries, `${program}-${key}`);
}

/** Compiles those of these programs that have changed. */
export async function compile(variant: Variant, wanted: string[]): Promise<void> {
  mkdirSync(binaries, { recursive: true });
  const missing = wanted.filter((program) => !existsSync(compiled(variant, program)));
  if (missing.length === 0) return;
  console.error(`Compiling for ${variant.name}: ${missing.join(' ')}`);
  // The compilers run on arm64, whatever they compile for.
  const compiler = await stage(variant.compiler, 'arm64');
  // A copy, because somebody may change the files now. The VM can miss a file in a folder that was there before.
  const copy = join(cacheFolder, `guest-source.${process.pid}.${variant.name}`);
  mkdirSync(copy, { recursive: true });
  const commands = missing.map((program) => {
    writeFileSync(join(copy, `${program}.c`), source(program));
    for (const [name, text] of headersOf(source(program))) writeFileSync(join(copy, name), text);
    const to = `/out/${basename(compiled(variant, program))}`;
    const extra = setting(program, 'flags') ?? '';
    // Another worktree may compile the same file now.
    const unfinished = `${to}.${process.pid}`;
    return `gcc ${variant.flags.join(' ')} -o ${unfinished} /src/${program}.c ${extra} -lm && mv ${unfinished} ${to}`;
  });
  const args = ['run', '--rm', '-i', '--network', 'none', '-v', `${copy}:/src:ro`, '-v', `${binaries}:/out`,
    compiler, 'xargs', '-0', '-P', '3', '-n', '1', 'sh', '-c'];
  const { code, stdout, stderr } = await withSlot('compiler', () =>
    run('docker', args, { input: commands.join('\0'), limitSeconds: 900 }));
  rmSync(copy, { recursive: true, force: true });
  if (code !== 0) {
    const lines = `${stdout}${stderr}`.split('\n');
    const errors = lines.filter((line) => /error|undefined/.test(line));
    console.error([...new Set(errors.length ? errors : lines)].slice(0, 30).join('\n'));
    process.exit(1);
  }
}

/** Alpine with what programs for glibc need. The runner adds the one program that it runs. */
export const baseImage = (platform: Architecture): string => `guest-base-${platform}`;

for (const platform of ['arm64', 'amd64'] as const) {
  addImage(baseImage(platform), () => {
    const version = hash(dockerfile);
    const reference = `cauldron-tests/guest-run-${platform}:${version}`;
    const make = (): Promise<void> => build(reference, platform, ['--target', 'run', folder]);
    return { platform, reference, file: `${baseImage(platform)}-${version}`, make };
  });

  // The images `guest-arm64` and `guest-amd64` are for people: they have all programs, in
  // /t/VARIANT/PROGRAM.
  const name = `guest-${platform}`;
  const own = variants.filter((variant) => variant.platform === platform);
  addImage(name, () => {
    const version = hash(...own.flatMap((variant) => programsFor(variant).map((program) => compiled(variant, program))));
    const reference = `cauldron-tests/${name}:${version}`;
    return { platform, reference, file: `${name}-${version}`, make: () => makeImage(reference, platform, own) };
  });
}

async function makeImage(reference: string, platform: Architecture, own: Variant[]): Promise<void> {
  for (const variant of own) await compile(variant, programsFor(variant));
  const { reference: base } = await getImage(baseImage(platform));
  const context = join(cacheFolder, `guest-${platform}.${process.pid}`);
  for (const variant of own) {
    mkdirSync(join(context, 't', variant.name), { recursive: true });
    for (const program of programsFor(variant)) {
      writeFileSync(join(context, 't', variant.name, program), readFileSync(compiled(variant, program)), { mode: 0o755 });
    }
  }
  writeFileSync(join(context, 'Dockerfile'), `FROM ${base}\nCOPY t /t\n`);
  try {
    await build(reference, platform, [context]);
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}
