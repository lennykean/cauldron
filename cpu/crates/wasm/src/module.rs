//! A module: types, imports, functions, and what goes into tables.

use crate::{Code, Type, name, signed, unsigned};
use alloc::vec::Vec;

/// The size of a memory in pages, or of a table in entries.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub min: u32,
    pub max: Option<u32>,
    pub shared: bool,
}

#[derive(Default)]
struct Section {
    count: u32,
    bytes: Vec<u8>,
}

impl Section {
    /// Writes the section with its number and length, if anything is in it.
    fn write(&self, id: u8, to: &mut Vec<u8>) {
        if self.count == 0 {
            return;
        }
        let mut count = Vec::with_capacity(5);
        unsigned(&mut count, self.count);
        to.push(id);
        unsigned(to, (count.len() + self.bytes.len()) as u32);
        to.extend_from_slice(&count);
        to.extend_from_slice(&self.bytes);
    }

    fn clear(&mut self) {
        self.count = 0;
        self.bytes.clear();
    }
}

/// Collects the parts of a module. Imports have to come before functions,
/// because both are counted together.
#[derive(Default)]
pub struct Module {
    types: Section,
    imports: Section,
    functions: Section,
    exports: Section,
    elements: Section,
    code: Section,
    /// Sections for tools and hints, written before the code.
    custom: Vec<u8>,
    /// Hints about branches, for each function that has any.
    hints: Section,
    imported_functions: u32,
    /// Memory for the hints of the current function.
    scratch: Vec<u8>,
}

impl Module {
    pub fn new() -> Module {
        Module::default()
    }

    /// Begins another module, with the memory of the last one.
    pub fn restart(&mut self) {
        for section in [
            &mut self.types,
            &mut self.imports,
            &mut self.functions,
            &mut self.exports,
            &mut self.elements,
            &mut self.code,
            &mut self.hints,
        ] {
            section.clear();
        }
        self.custom.clear();
        self.imported_functions = 0;
    }

    /// Adds the type of a function, and returns its number.
    pub fn function_type(&mut self, takes: &[Type], returns: &[Type]) -> u32 {
        let to = &mut self.types.bytes;
        to.push(0x60);
        for types in [takes, returns] {
            unsigned(to, types.len() as u32);
            to.extend(types.iter().map(|ty| *ty as u8));
        }
        self.types.count += 1;
        self.types.count - 1
    }

    fn import(&mut self, module: &str, field: &str, kind: u8) -> &mut Vec<u8> {
        self.imports.count += 1;
        let to = &mut self.imports.bytes;
        name(to, module);
        name(to, field);
        to.push(kind);
        to
    }

    /// Returns the number of the function, for calls.
    pub fn import_function(&mut self, module: &str, field: &str, ty: u32) -> u32 {
        debug_assert_eq!(self.functions.count, 0, "imports come first");
        unsigned(self.import(module, field, 0x00), ty);
        self.imported_functions += 1;
        self.imported_functions - 1
    }

    /// A table of functions.
    pub fn import_table(&mut self, module: &str, field: &str, size: Limits) {
        let to = self.import(module, field, 0x01);
        to.push(0x70);
        limits(to, size);
    }

    /// A global that never changes. They have numbers of their own.
    pub fn import_constant(&mut self, module: &str, field: &str, ty: Type) {
        let to = self.import(module, field, 0x03);
        to.extend([ty as u8, 0x00]);
    }

    pub fn import_memory(&mut self, module: &str, field: &str, size: Limits) {
        limits(self.import(module, field, 0x02), size);
    }

    /// Adds a function, and returns its number, for calls.
    pub fn function(&mut self, ty: u32, code: &Code) -> u32 {
        unsigned(&mut self.functions.bytes, ty);
        self.functions.count += 1;
        let number = self.imported_functions + self.functions.count - 1;
        self.scratch.clear();
        let hints = code.finish(&mut self.code.bytes, &mut self.scratch);
        self.code.count += 1;
        if hints > 0 {
            unsigned(&mut self.hints.bytes, number);
            unsigned(&mut self.hints.bytes, hints);
            self.hints.bytes.extend_from_slice(&self.scratch);
            self.hints.count += 1;
        }
        number
    }

    pub fn export_function(&mut self, field: &str, function: u32) {
        name(&mut self.exports.bytes, field);
        self.exports.bytes.push(0x00);
        unsigned(&mut self.exports.bytes, function);
        self.exports.count += 1;
    }

    /// Puts a function into the first table when the module starts.
    pub fn element(&mut self, at: u32, function: u32) {
        let to = &mut self.elements.bytes;
        to.push(0x00);
        to.push(0x41);
        signed(to, at as i32 as i64);
        to.push(0x0B);
        to.push(1);
        unsigned(to, function);
        self.elements.count += 1;
    }

    /// Adds a section that the browser ignores.
    pub fn custom(&mut self, field: &str, contents: &[u8]) {
        custom(&mut self.custom, field, contents);
    }

    /// Writes the whole module.
    pub fn finish(&self, to: &mut Vec<u8>) {
        to.extend_from_slice(b"\0asm\x01\0\0\0");
        to.extend_from_slice(&self.custom);
        self.types.write(1, to);
        self.imports.write(2, to);
        self.functions.write(3, to);
        self.exports.write(7, to);
        self.elements.write(9, to);
        if self.hints.count > 0 {
            let mut contents = Vec::with_capacity(self.hints.bytes.len() + 5);
            unsigned(&mut contents, self.hints.count);
            contents.extend_from_slice(&self.hints.bytes);
            custom(to, "metadata.code.branch_hint", &contents);
        }
        self.code.write(10, to);
    }
}

fn custom(to: &mut Vec<u8>, field: &str, contents: &[u8]) {
    let mut head = Vec::with_capacity(field.len() + 5);
    name(&mut head, field);
    to.push(0);
    unsigned(to, (head.len() + contents.len()) as u32);
    to.extend_from_slice(&head);
    to.extend_from_slice(contents);
}

fn limits(to: &mut Vec<u8>, size: Limits) {
    to.push(size.max.is_some() as u8 | (size.shared as u8) << 1);
    unsigned(to, size.min);
    if let Some(max) = size.max {
        unsigned(to, max);
    }
}
