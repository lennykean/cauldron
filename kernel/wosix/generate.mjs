// Reads wosix.toml and writes everything that is derived from it.
//   node wosix/generate.mjs           write the files
//   node wosix/generate.mjs --check   fail if a file is out of date
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const definition = parse(await readFile(at('wosix.toml'), 'utf8'));
const { module, types, struct: structs, call: calls, constants } = definition;

/**
 * Calls that only read one number, and do not even enter the kernel. That is not
 * a property of the interface but of our kernel, so it is not in wosix.toml.
 */
const QUICK = new Set(['getpid']);

// --- Checks -----------------------------------------------------------------

const structByName = new Map(structs.map((item) => [item.name, item]));
const constantNames = new Set();
const problems = [];
const problem = (text) => problems.push(text);

const sizeOf = (field) => {
  if (field.pointer) return 4;
  if (field.count === 'rest') return 0;
  return (structByName.get(field.type)?.size ?? types[field.type]?.size) * (field.count ?? 1);
};
const alignOf = (field) => {
  if (field.pointer) return 4;
  const inner = structByName.get(field.type);
  return inner ? Math.max(...inner.fields.map(alignOf)) : types[field.type]?.size;
};
const checkType = ({ type }, where) => {
  if (!types[type] && !structByName.has(type)) problem(`${where}: unknown type ${type}`);
};

for (const { name, size, fields } of structs) {
  let end = 0;
  for (const field of fields) {
    const where = `${name}.${field.name}`;
    checkType(field, where);
    if (field.offset % alignOf(field)) problem(`${where}: offset ${field.offset} is not aligned`);
    if (field.offset !== end) problem(`${where}: offset ${field.offset} leaves a hole or overlaps, expected ${end}`);
    end = field.offset + sizeOf(field);
  }
  const align = Math.max(...fields.map(alignOf));
  if (size !== Math.ceil(end / align) * align) problem(`${name}: size ${size}, but the fields end at ${end}`);
}
for (const group of constants) {
  for (const { name } of group.values) {
    if (constantNames.has(name)) problem(`${name} is defined twice`);
    constantNames.add(name);
  }
}
const callNames = new Set();
for (const call of calls) {
  if (callNames.has(call.name)) problem(`call ${call.name} is defined twice`);
  callNames.add(call.name);
  for (const param of call.params) {
    checkType(param, call.name);
    if (!param.pointer && !types[param.type]?.wasm) problem(`${call.name}: ${param.name} must be a pointer`);
  }
  for (const error of call.errors ?? []) {
    if (!constantNames.has(error)) problem(`${call.name}: unknown error ${error}`);
  }
  if (call.waits && call.restarts !== 'always' && !call.errors?.includes('EINTR')) problem(`${call.name}: waits, so it needs EINTR`);
  if (call.restarts && !call.waits) problem(`${call.name}: cannot restart if it never waits`);
  if (!call.noreturn && !call.returns) problem(`${call.name}: says nothing about its result`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}

// --- Helpers ----------------------------------------------------------------

const NOTICE = 'Generated from wosix.toml by generate.mjs. Do not edit.';
const camel = (name) => name.replace(/(^|_)(\w)/g, (_, __, letter) => letter.toUpperCase());
const lines = (text) => text.trim().split('\n');
const comment = (text, start, indent = '') =>
  text ? lines(text).map((line) => `${indent}${start} ${line}`.trimEnd()).join('\n') + '\n' : '';
/** When a call is made again after signal handlers ran. */
const restarts = (call) => ({ true: 'IfWanted', always: 'Always' })[call.restarts] ?? 'Never';
/** Never returns, as opposed to only returning an error. */
const isFinal = (call) => call.noreturn && !call.errors;
const resultType = (call) => types[call.result ?? 'i32'];
/** The description of a call, including what it returns. */
const describe = ({ doc, returns, errors }) => {
  if (returns) return `${doc.trim()}\nReturns ${returns}${errors ? ', or a negative error number' : ''}.`;
  return errors ? `${doc.trim()}\nOnly returns if it fails, with a negative error number.` : doc;
};

const number = (value, format) => {
  if (format === 'octal' && value !== 0) {
    const octal = value.toString(8);
    return { c: `0${octal}`, rust: `0o${octal}`, text: `0${octal}` };
  }
  const text = format === 'hex' ? `0x${value.toString(16)}` : `${value}`;
  return { c: text, rust: text, text };
};

// --- C header ---------------------------------------------------------------

function cHeader() {
  /** Ends with a space or a star, so that a name can follow. */
  const cType = ({ type, pointer }) => {
    const base = structByName.has(type) ? `struct wosix_${type}` : types[type].c;
    if (!pointer) return `${base} `;
    return `${pointer === 'in' ? 'const ' : ''}${base} *`;
  };
  let out = `/* ${NOTICE} */\n#ifndef WOSIX_H\n#define WOSIX_H\n\n#include <stdint.h>\n\n`;
  out += '#ifdef __cplusplus\nextern "C" {\n#endif\n\n';
  for (const { name, format, values } of constants) {
    out += `/* ${name} */\n`;
    const width = Math.max(...values.map((value) => value.name.length));
    for (const value of values) {
      const text = number(value.value, format).c;
      const doc = value.doc ? ` /* ${value.doc} */` : '';
      out += `#define WOSIX_${value.name.padEnd(width)} ${value.value < 0 ? `(${text})` : text}${doc}\n`;
    }
    out += '\n';
  }
  for (const { name } of structs) out += `struct wosix_${name};\n`;
  out += '\n';
  for (const { name, size, doc, fields } of structs) {
    out += `/* ${lines(doc).join('\n * ')} */\nstruct wosix_${name} {\n`;
    for (const field of fields) {
      const array = field.count && !field.pointer ? `[${field.count === 'rest' ? '' : field.count}]` : '';
      out += `    ${cType(field)}${field.name}${array};${field.doc ? ` /* ${field.doc} */` : ''}\n`;
    }
    out += '};\n';
    out += `_Static_assert(sizeof(struct wosix_${name}) == ${size}, "size of wosix_${name}");\n`;
    for (const field of fields) {
      out += `_Static_assert(__builtin_offsetof(struct wosix_${name}, ${field.name}) == ${field.offset}, "wosix_${name}.${field.name}");\n`;
    }
    out += '\n';
  }
  for (const call of calls) {
    const params = call.params.map((param) =>
      param.count ? `${cType(param).replace(/ ?\*$/, '')} ${param.name}[${param.count}]` : `${cType(param)}${param.name}`);
    out += `/* ${lines(describe(call)).join('\n * ')} */\n`;
    out += `__attribute__((import_module("${module}"), import_name("${call.name}")${isFinal(call) ? ', noreturn' : ''}))\n`;
    out += `${isFinal(call) ? 'void' : resultType(call).c} wosix_${call.name}(${params.join(', ') || 'void'});\n\n`;
  }
  out += '#ifdef __cplusplus\n}\n#endif\n\n#endif\n';
  return out;
}

// --- Rust -------------------------------------------------------------------

/** `type` is a word of the language. */
const rustName = (name) => (name === 'type' ? 'kind' : name);
const rustType = (type) => (structByName.has(type) ? camel(type) : types[type].rust);

function rustConstants() {
  let out = '';
  for (const { name, type, format, values } of constants) {
    out += `// ${name}\n`;
    for (const value of values) {
      out += comment(value.doc, '///');
      out += `pub const ${value.name}: ${types[type].rust} = ${number(value.value, format).rust};\n`;
    }
    out += '\n';
  }
  return out;
}

function rustStructs(pointerType) {
  const fieldType = (field) => {
    if (field.pointer) return pointerType(field);
    const type = rustType(field.type);
    return field.count ? `[${type}; ${field.count === 'rest' ? 0 : field.count}]` : type;
  };
  let out = '';
  for (const { name, size, doc, fields } of structs) {
    out += comment(doc, '///');
    out += `#[repr(C)]\n#[derive(Clone, Copy)]\npub struct ${camel(name)} {\n`;
    for (const field of fields) {
      out += comment(field.doc, '///', '    ');
      out += `    pub ${rustName(field.name)}: ${fieldType(field)},\n`;
    }
    out += '}\n\nconst _: () = {\n';
    out += `    assert!(core::mem::size_of::<${camel(name)}>() == ${size});\n`;
    for (const field of fields) {
      out += `    assert!(core::mem::offset_of!(${camel(name)}, ${rustName(field.name)}) == ${field.offset});\n`;
    }
    out += '};\n\n';
  }
  return out;
}

/** Lets a program fill in only some of the fields. The rest are zero. */
const rustDefaults = () =>
  structs.map(({ name }) => `impl Default for ${camel(name)} {\n    fn default() -> Self {\n        unsafe { core::mem::zeroed() }\n    }\n}\n\n`).join('');

/** What a Rust program uses. */
function rustBindings() {
  const pointer = ({ type, pointer: direction, count }) =>
    `*${direction === 'in' ? 'const' : 'mut'} ${count ? `[${rustType(type)}; ${count}]` : rustType(type)}`;
  let out = `//! ${NOTICE}\n//!\n//! The wosix calls, for programs written in Rust.\n#![cfg_attr(rustfmt, rustfmt_skip)]\n#![no_std]\n\n`;
  out += rustConstants() + rustStructs(pointer) + rustDefaults();
  out += `#[link(wasm_import_module = "${module}")]\nunsafe extern "C" {\n`;
  for (const call of calls) {
    const params = call.params.map((param) => `${param.name}: ${param.pointer ? pointer(param) : types[param.type].rust}`);
    out += comment(describe(call), '///', '    ');
    out += `    pub fn ${call.name}(${params.join(', ')}) -> ${isFinal(call) ? '!' : resultType(call).rust};\n`;
  }
  out += '}\n';
  return out;
}

/** What the kernel uses: the same layouts, but with program addresses. */
function kernelTypes() {
  let out = `// ${NOTICE}\n#![cfg_attr(rustfmt, rustfmt_skip)]\n#![allow(dead_code)]\n\nuse crate::program::Address;\n\n`;
  out += `/// The import module that programs use.\npub const MODULE: &str = "${module}";\n\n`;
  out += rustConstants() + rustStructs(() => 'Address');
  out += '/// What a signal does to a program that has no handler for it.\n';
  out += '#[derive(Clone, Copy, PartialEq, Eq)]\npub enum DefaultAction {\n    End,\n    Ignore,\n    Stop,\n    Continue,\n}\n\n';
  const { values } = constants.find((group) => group.name === 'Signals');
  out += 'pub const fn default_action(signal: i32) -> Option<DefaultAction> {\n    match signal {\n';
  for (const action of ['end', 'ignore', 'stop', 'continue']) {
    const names = values.filter((value) => value.default === action).map((value) => value.name);
    out += `        ${names.join('\n        | ')} => Some(DefaultAction::${camel(action)}),\n`;
  }
  out += '        _ => None,\n    }\n}\n';
  return out;
}

/** The functions that programs call. */
function kernelEntries() {
  let out = `// ${NOTICE}\n//\n// Each function is one import of a program. The signature comes from the\n// definition, so a mismatch with calls.rs does not compile.\n#![cfg_attr(rustfmt, rustfmt_skip)]\n\n`;
  out += 'use crate::calls;\nuse crate::program::Address;\nuse crate::thread::{Restarts, enter, leave, leave_or_repeat};\n\n';
  for (const call of calls) {
    const params = call.params.map((param) => `${param.name}: ${param.pointer ? 'Address' : types[param.type].rust}`);
    const names = call.params.map((param) => param.name);
    const run = `calls::${call.name}(${['thread', ...names].join(', ')})`;
    out += `#[unsafe(export_name = "${module}.${call.name}")]\n`;
    out += `pub extern "C" fn ${call.name}(${params.join(', ')})${isFinal(call) ? '' : ` -> ${resultType(call).rust}`} {\n`;
    if (QUICK.has(call.name)) {
      out += `    calls::${call.name}(${names.join(', ')})\n`;
    } else if (isFinal(call)) {
      // After `vfork`, `exit` comes back.
      out += `    let thread = enter();\n    leave(thread, ${run})\n`;
    } else if (call.waits) {
      // A pause can interrupt it. Then it is made again.
      out += '    loop {\n        let thread = enter();\n';
      out += `        if let Some(reply) = leave_or_repeat(thread, ${run}, Restarts::${restarts(call)}) {\n            return reply;\n        }\n    }\n`;
    } else {
      out += `    let thread = enter();\n    leave(thread, ${run})\n`;
    }
    out += '}\n\n';
  }
  return out.trimEnd() + '\n';
}

// --- Reference --------------------------------------------------------------

function reference() {
  const code = (text) => `\`${text}\``;
  const access = { in: 'read by the kernel', out: 'written by the kernel', inout: 'read and written by the kernel' };
  const typeText = ({ type, pointer, count }) => {
    const many = typeof count === 'number' ? `${count} × ` : '';
    return `${pointer ? 'pointer to ' : ''}${many}${code(type)}`;
  };
  const table = (head, rows) =>
    `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((row) => `| ${row.join(' | ')} |\n`).join('')}`;

  let out = `<!-- ${NOTICE} -->\n# wosix call reference\n\nImport module: ${code(module)}. A negative result is an error number.\n`;
  for (const group of new Set(calls.map((call) => call.group))) {
    out += `\n## ${group}\n`;
    for (const call of calls.filter((item) => item.group === group)) {
      out += `\n### ${call.name}\n\n${code(`${call.name}(${call.params.map((param) => param.name).join(', ')})`)}\n\n${lines(call.doc).join(' ')}\n\n`;
      if (call.params.length) {
        const rows = call.params.map((param) =>
          [code(param.name), typeText(param), [access[param.pointer], param.optional && 'or null'].filter(Boolean).join(', ')]);
        out += `${table(['Parameter', 'Type', ''], rows)}\n`;
      }
      if (call.returns) out += `**Returns** ${call.returns}.`;
      else out += call.errors ? 'Only returns if it fails.' : 'Does not return.';
      const again = { Never: '', IfWanted: ' Continues after a handler with `SA_RESTART`.', Always: ' Continues after every handler.' };
      if (call.waits) out += ` **Can wait.**${again[restarts(call)]}`;
      if (call.errors) out += ` **Errors:** ${call.errors.map(code).join(' ')}`;
      out += '\n';
    }
  }
  out += '\n## Structures\n';
  for (const { name, size, doc, fields } of structs) {
    const rows = fields.map((field) => [field.offset, code(field.name), typeText(field), field.doc ?? '']);
    out += `\n### ${name}\n\n${lines(doc).join(' ')}\n\n${size} bytes.\n\n${table(['Offset', 'Field', 'Type', ''], rows)}`;
  }
  out += '\n## Constants\n';
  for (const { name, format, values } of constants) {
    const rows = values.map((value) => [code(value.name), number(value.value, format).text, value.doc ?? '']);
    out += `\n### ${name}\n\n${table(['Name', 'Value', ''], rows)}`;
  }
  return out;
}

// --- Output -----------------------------------------------------------------

const outputs = {
  'wosix.h': cHeader(),
  'reference.md': reference(),
  'rust/src/lib.rs': rustBindings(),
  '../babayaga/src/abi.rs': kernelTypes(),
  '../babayaga/src/entry.rs': kernelEntries(),
};
const check = process.argv.includes('--check');
let stale = 0;
for (const [path, text] of Object.entries(outputs)) {
  const current = await readFile(at(path), 'utf8').catch(() => null);
  if (current === text) continue;
  if (check) {
    console.error(`${path} is out of date. Run: npm run generate`);
    stale++;
  } else {
    await writeFile(at(path), text);
    console.log(`wrote wosix/${path}`);
  }
}
if (stale) process.exit(1);
