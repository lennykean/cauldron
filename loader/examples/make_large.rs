//! Builds a valid ~10 MB wasm module by cloning a real compiled module's defined
//! functions N times (keeping imports, types, globals, memory, table and data).
//!
//!     cargo run --release --example make_large -- <input.wasm> <output.wasm> [copies]

use std::convert::Infallible;
use wasm_encoder::reencode::{Error, Reencode, utils};
use wasm_encoder::{
    CodeSection, DataCountSection, DataSection, ElementSection, ExportSection, FunctionSection,
    GlobalSection, ImportSection, MemorySection, Module, TableSection, TagSection, TypeSection,
};
use wasmparser::{Parser, Payload, TypeRef, Validator, WasmFeatures};

struct Shift {
    imports: u32,
    offset: u32,
}

impl Reencode for Shift {
    type Error = Infallible;

    fn function_index(&mut self, func: u32) -> Result<u32, Error<Infallible>> {
        Ok(if func < self.imports { func } else { func + self.offset })
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let input_path = &args[1];
    let output_path = &args[2];
    let copies: u32 = args.get(3).map_or(9, |s| s.parse().unwrap());
    let input = std::fs::read(input_path).unwrap();

    let mut imports = 0u32;
    let mut func_types = Vec::new();
    let mut bodies = Vec::new();
    let mut types = None;
    let mut import_sec = None;
    let mut tables = None;
    let mut memories = None;
    let mut tags = None;
    let mut globals = None;
    let mut exports = None;
    let mut elements = None;
    let mut data_count = None;
    let mut data = None;

    for payload in Parser::new(0).parse_all(&input) {
        match payload.unwrap() {
            Payload::TypeSection(s) => types = Some(s),
            Payload::ImportSection(s) => {
                for imp in s.clone().into_imports() {
                    if matches!(imp.unwrap().ty, TypeRef::Func(_) | TypeRef::FuncExact(_)) {
                        imports += 1;
                    }
                }
                import_sec = Some(s);
            }
            Payload::FunctionSection(s) => {
                for ty in s {
                    func_types.push(ty.unwrap());
                }
            }
            Payload::TableSection(s) => tables = Some(s),
            Payload::MemorySection(s) => memories = Some(s),
            Payload::TagSection(s) => tags = Some(s),
            Payload::GlobalSection(s) => globals = Some(s),
            Payload::ExportSection(s) => exports = Some(s),
            Payload::ElementSection(s) => elements = Some(s),
            Payload::DataCountSection { count, .. } => data_count = Some(count),
            Payload::CodeSectionEntry(body) => bodies.push(body),
            Payload::DataSection(s) => data = Some(s),
            _ => {}
        }
    }

    let defined = func_types.len() as u32;
    let mut id = Shift { imports, offset: 0 };
    let mut out = Module::new();

    if let Some(s) = types {
        let mut sec = TypeSection::new();
        id.parse_type_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = import_sec {
        let mut sec = ImportSection::new();
        id.parse_import_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    {
        let mut sec = FunctionSection::new();
        for _ in 0..copies {
            for &ty in &func_types {
                sec.function(ty);
            }
        }
        out.section(&sec);
    }
    if let Some(s) = tables {
        let mut sec = TableSection::new();
        id.parse_table_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = memories {
        let mut sec = MemorySection::new();
        id.parse_memory_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = tags {
        let mut sec = TagSection::new();
        id.parse_tag_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = globals {
        let mut sec = GlobalSection::new();
        id.parse_global_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = exports {
        let mut sec = ExportSection::new();
        id.parse_export_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(s) = elements {
        let mut sec = ElementSection::new();
        id.parse_element_section(&mut sec, s).unwrap();
        out.section(&sec);
    }
    if let Some(count) = data_count {
        out.section(&DataCountSection { count });
    }
    {
        let mut sec = CodeSection::new();
        for copy in 0..copies {
            let mut shift = Shift { imports, offset: copy * defined };
            for body in &bodies {
                utils::parse_function_body(&mut shift, &mut sec, body.clone()).unwrap();
            }
        }
        out.section(&sec);
    }
    if let Some(s) = data {
        let mut sec = DataSection::new();
        id.parse_data_section(&mut sec, s).unwrap();
        out.section(&sec);
    }

    let bytes = out.finish();
    Validator::new_with_features(WasmFeatures::all()).validate_all(&bytes).unwrap();
    std::fs::write(output_path, &bytes).unwrap();
    println!(
        "{output_path}: {} bytes ({:.2} MiB), {} functions",
        bytes.len(),
        bytes.len() as f64 / (1024.0 * 1024.0),
        defined * copies
    );
}
