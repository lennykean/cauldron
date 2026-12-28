// Compares the crate `libc`, as our sysroot has it, with the headers of our C library:
// sizes and fields of all structures, values of all constants, types of all functions.
//   node kernel/rust-std/test/headers.ts
//   node kernel/rust-std/test/headers.ts --missing     also lists what only Rust knows
//
// It writes two programs that print the same table, one in Rust and one in C, and runs
// both on our kernel. The linker compares the functions.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tree } from '../../../tests/src/paths.ts';
import { limitThisScript } from '../../../tools/limit.ts';

limitThisScript({ megabytes: 4000, seconds: 600 });

const out = join(tree, 'kernel/build/rust-std-headers');
mkdirSync(out, { recursive: true });

/** What may be different, and why. */
const allowed: [RegExp, string][] = [
  [/^(size|alignment) (fpos_t|timezone)$/, 'the crate only has pointers to them'],
  [/^(alignment pthread_\w+_t|size pthread_barrier_t)$/, 'a larger alignment than necessary'],
  [/(msqid|shmid)_ds|ipc_perm/, 'wosix has no System V IPC'],
  [/^value IPPROTO_MAX$/, 'it grows with every new protocol'],
];

/** Runs a shell command in the worktree, with the tools of the project. */
function sh(command: string): { status: number | null; output: string } {
  const { status, stdout, stderr } = spawnSync('sh', ['-c', `. tools/env.sh; ${command}`],
    { cwd: tree, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 300_000 });
  return { status, output: stdout + stderr };
}

function must(command: string): string {
  const { status, output } = sh(command);
  if (status !== 0) throw new Error(`${command}\n${output.slice(-3000)}`);
  return output;
}

const sysroot = must('kernel/rust-std/sysroot.sh').trim();
const cSysroot = must('kernel/libc/sysroot.sh').trim();
const target = 'wasm32-wosix-linux-musl';
const vendor = join(sysroot, 'lib/rustlib/src/rust/library/vendor');
const crate = join(vendor, readdirSync(vendor).find((name) => name.startsWith('libc-0.2'))!, 'src/lib.rs');
const crateOptions = `--crate-name libc --edition 2021 --cfg 'feature="std"' --cap-lints allow
  --cfg musl_v1_2_3 --cfg musl32_time64 --cfg linux_time_bits64`.replace(/\s+/g, ' ');

// --- What the crate has -------------------------------------------------------------------------

interface Item {
  id: number;
  name: string | null;
  visibility: unknown;
  inner: Record<string, any>;
}
must(`"$(dirname "$(cat ${sysroot}/rustc-path)")/rustdoc" --sysroot ${sysroot} --target ${target} -Zunstable-options \
  --output-format json ${crateOptions} ${crate} -o ${out}`);
const index: Record<string, Item> = JSON.parse(readFileSync(join(out, 'libc.json'), 'utf8')).index;
const items = Object.values(index);
const names = (kind: string): string[] =>
  [...new Set(items.filter((item) => item.inner[kind] && item.visibility === 'public').map((item) => item.name!))].sort();

const structures = new Map<string, string[]>();
for (const item of items) {
  const fields: number[] | undefined = item.inner.struct?.kind.plain?.fields ?? item.inner.union?.fields;
  // Names like __c_anonymous_ifr_ifru are inventions of the crate.
  if (!fields || item.visibility !== 'public' || item.name!.startsWith('__c_anonymous')) continue;
  structures.set(item.name!, fields.map((id) => index[id]).filter((field) => field.visibility === 'public').map((field) => field.name!));
}
/** The type of a constant, if it is a number. */
const numbers = new Map<string, string>();
for (const item of items) {
  if (item.inner.constant && item.visibility === 'public') numbers.set(item.name!, JSON.stringify(item.inner.constant.type));
}
const constants = [...numbers].filter(([, type]) => !/raw_pointer|array|borrowed_ref|in6_addr|pthread_\w+_t|f64|f32|bool/.test(type)).map(([name]) => name);

// --- The same table from both languages -----------------------------------------------------------

const rust = [
  `#![allow(deprecated)]
use std::mem::{align_of, offset_of, size_of};
fn size<T, F>(_: fn(*const T) -> *const F) -> usize { size_of::<F>() }
fn main() {`,
  ...[...structures].map(([name, fields]) => [
    `    println!("size ${name} {}", size_of::<libc::${name}>());`,
    `    println!("alignment ${name} {}", align_of::<libc::${name}>());`,
    ...fields.map((field) => `    println!("offset ${name}.${field} {}", offset_of!(libc::${name}, ${field}));
    println!("width ${name}.${field} {}", size(|x: *const libc::${name}| unsafe { &raw const (*x).${field} }));`),
  ].join('\n')),
  ...constants.map((name) => `    println!("value ${name} {}", libc::${name} as i64 as u32);`),
  '}\n',
].join('\n');

/** Fields that have another name in C. */
const cField = (field: string): string =>
  field.replace(/^(st_[amc]tim)e_nsec$/, '$1.tv_nsec').replace(/^type_$/, 'type').replace(/^r#/, '');

const headers = must(`cd ${cSysroot}/include && find . -name '*.h' | sort`).split('\n').map((name) => name.slice(2))
  .filter((name) => name && !/^(bits|scsi)\/|^(wosix|tgmath|re_comp|sys\/(user|reg|io|procfs|ptrace|kd|vt|soundcard|elf))\.h$/.test(name));
let lines = [
  ...[...structures].flatMap(([name, fields]) => [`struct ${name}`, `union ${name}`, name].flatMap((type) => [
    `  printf("size ${name} %zu\\n", sizeof(${type}));`,
    `  printf("alignment ${name} %zu\\n", _Alignof(${type}));`,
    ...fields.map((field) => `  printf("offset ${name}.${field} %zu\\n", __builtin_offsetof(${type}, ${cField(field)}));`),
    ...fields.map((field) => `  printf("width ${name}.${field} %zu\\n", sizeof(((${type} *)0)->${cField(field)}));`),
  ])),
  ...constants.map((name) => `  printf("value ${name} %u\\n", (unsigned)${name});`),
];
const source = join(out, 'headers.c');
const compile = `${cSysroot}/bin/wosix-cc -std=gnu23 -D_GNU_SOURCE -O1 -w -ferror-limit=0 -fno-caret-diagnostics ${source} -o ${out}/c.wasm --no-wasm-opt`;
for (;;) {
  const begin = [...headers.map((name) => `#include <${name}>`), 'int main(void) {'];
  writeFileSync(source, [...begin, ...lines, '}', ''].join('\n'));
  const { status, output } = sh(compile);
  if (status === 0) break;
  // What C does not know goes away. The rest has to compile then.
  const unknown = new Set([...output.matchAll(/headers\.c:(\d+):\d+: error/g)].map((match) => Number(match[1]) - begin.length - 1));
  if (!unknown.size || [...unknown].some((line) => line < 0)) throw new Error(output.slice(0, 3000));
  lines = lines.filter((_, line) => !unknown.has(line));
}

const table = (wasm: string): Map<string, string> => {
  const text = must(`node kernel/rust-std/run.mjs ${wasm}`);
  // The first one counts: `sizeof(struct stat)` comes before `sizeof(stat)`, which is a function.
  return new Map(text.trim().split('\n').reverse()
    .map((line) => [line.slice(0, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)]));
};
writeFileSync(join(out, 'rust.rs'), rust);
const rustc = `${sysroot}/bin/rustc --target ${target}`;
must(`${rustc} --crate-type rlib ${crateOptions} ${crate} -o ${out}/liblibc.rlib`);
must(`${rustc} --edition 2024 ${out}/rust.rs --extern libc=${out}/liblibc.rlib -o ${out}/rust.wasm`);
const ours = table(`${out}/rust.wasm`);
const theirs = table(`${out}/c.wasm`);

let wrong = 0;
const count: Record<string, number> = {};
const missing: string[] = [];
for (const [what, value] of ours) {
  const expected = theirs.get(what);
  const kind = what.split(' ')[0];
  if (expected === undefined) missing.push(what);
  else if (expected === value) count[kind] = (count[kind] ?? 0) + 1;
  else if (!allowed.some(([pattern]) => pattern.test(what))) {
    console.log(`${what}: ${value} in Rust, ${expected} in C`);
    wrong++;
  }
}

// --- Functions ------------------------------------------------------------------------------------

const defined = new Set(must(`llvm-nm --defined-only --extern-only ${cSysroot}/lib/libc.a`).split('\n').map((line) => line.split(' ').at(-1)!));
const functions = names('function').filter((name) => defined.has(name));
writeFileSync(join(out, 'functions.rs'), `#![allow(deprecated)]\nfn main() {\n${
  functions.map((name) => `    std::hint::black_box(libc::${name} as *const ());`).join('\n')}\n}\n`);
// A few need something that our library does not have, such as threads. Their types count all the same.
const { status, output } = sh(`${rustc} --edition 2024 ${out}/functions.rs --extern libc=${out}/liblibc.rlib -Clink-arg=--allow-undefined -o ${out}/functions.wasm`);
const mismatches = [...output.matchAll(/function signature mismatch: (\w+)\n.*defined as (.*) in .*\n.*defined as (.*) in /g)];
if (status !== 0 && !mismatches.length) throw new Error(output.slice(0, 3000));
for (const [, name, one, other] of mismatches) console.log(`${name}: ${one} and ${other}`);

if (process.argv.includes('--missing')) console.log(missing.join('\n'));
console.log(`The same in Rust and in C: ${count.size} structures with ${count.offset} fields, ${count.value} constants, ${
  functions.length - mismatches.length} functions. Only Rust has ${missing.length} of them. ${wrong + mismatches.length} are different.`);
process.exitCode = wrong + mismatches.length ? 1 : 0;
