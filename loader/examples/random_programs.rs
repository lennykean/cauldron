//! Writes random valid programs for scripts/fuzz.mjs.
//!
//!     cargo run --release --example random_programs -- <folder> <how many> <first seed>
//!
//! Every function of a program gets a driver, `run0`, `run1` and so on. It calls
//! the function with fixed arguments and keeps the results in the globals `out0`
//! and so on. A counter ends programs that would run forever. Programs whose name
//! ends in `-copyable` keep all of their state in memory and in globals.

use arbitrary::Unstructured;
use wasm_encoder::reencode::{Error, Reencode, utils};
use wasm_encoder::{
    CodeSection, ConstExpr, ExportKind, ExportSection, Function, FunctionSection, GlobalSection,
    GlobalType, Instruction as I, TypeSection, ValType,
};
use wasmparser::{Parser, Payload, TypeRef, ValType as V};

const OUTPUTS: u32 = 16;

/// 2 MiB
const MAX_PAGES: u64 = 32;

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

fn copyable(seed: u64) -> bool {
    seed % 3 != 0
}

fn random_program(seed: u64) -> Option<Vec<u8>> {
    let mut random = Random(seed);
    let bytes: Vec<u8> = (0..4096 + random.next() % 8192).flat_map(|_| random.next().to_le_bytes()).collect();
    let choice = |bit: u32| seed >> bit & 1 == 1;
    // Tables and dropped segments are not copied to a new instance.
    use wasm_smith::{InstructionKind as K, InstructionKinds};
    let all_but_tables = [K::Numeric, K::Vector, K::Reference, K::Parametric, K::Variable, K::Memory, K::Control];
    let instructions =
        if copyable(seed) { InstructionKinds::new(&all_but_tables) } else { InstructionKinds::all() };
    let config = wasm_smith::Config {
        allowed_instructions: instructions,
        max_imports: 0,
        min_funcs: 3,
        max_funcs: 12,
        min_types: 3,
        max_types: 12,
        min_globals: 1,
        max_globals: 6,
        max_tags: 4,
        max_instructions: 60 + (seed % 5) as usize * 60,
        max_nesting_depth: 8,
        min_memories: 1,
        max_memories: 1,
        max_memory32_bytes: 1 << 20,
        min_exports: 1,
        export_everything: true,
        allow_start_export: false,
        canonicalize_nans: true,
        disallow_traps: choice(0) || choice(1),
        exceptions_enabled: !choice(2) || choice(3),
        tail_call_enabled: choice(4),
        multi_value_enabled: true,
        simd_enabled: choice(5),
        // Most programs that keep references during a call cannot be saved.
        reference_types_enabled: seed % 5 == 0,
        bulk_memory_enabled: choice(6) && !copyable(seed),
        gc_enabled: false,
        relaxed_simd_enabled: false,
        threads_enabled: false,
        memory64_enabled: false,
        wide_arithmetic_enabled: false,
        custom_page_sizes_enabled: false,
        generate_custom_sections: false,
        ..Default::default()
    };
    let mut module = wasm_smith::Module::new(config, &mut Unstructured::new(&bytes)).ok()?;
    module.ensure_termination(400).ok()?;
    Some(module.to_bytes())
}

/// Adds the drivers.
struct Drivers {
    types: Vec<Option<(Vec<V>, Vec<V>)>>,
    functions: Vec<u32>,
    globals: u32,
}

impl Drivers {
    fn body(&self, function: u32) -> Option<Function> {
        let (params, results) = self.types[self.functions[function as usize] as usize].as_ref()?;
        let locals: Vec<ValType> = results.iter().filter_map(|ty| convert(*ty)).collect();
        if locals.len() < results.len() {
            return None;
        }
        let mut f = Function::new_with_locals_types(locals);
        for (i, ty) in params.iter().enumerate() {
            let n = i as i64 * 7 + 3;
            f.instruction(&match ty {
                V::I32 => I::I32Const(n as i32),
                V::I64 => I::I64Const(n),
                V::F32 => I::F32Const((n as f32 + 0.5).into()),
                V::F64 => I::F64Const((n as f64 + 0.25).into()),
                V::V128 => I::V128Const(n as i128 * 0x1_0000_0001_0000_0001),
                V::Ref(_) => return None,
            });
        }
        f.instruction(&I::Call(function));
        for i in (0..results.len() as u32).rev() {
            f.instruction(&I::LocalSet(i));
        }
        let mut output = self.globals;
        let mut keep = |f: &mut Function, i: usize, how: &[I]| {
            if output < self.globals + OUTPUTS {
                f.instruction(&I::LocalGet(i as u32));
                how.iter().for_each(|i| {
                    f.instruction(i);
                });
                f.instruction(&I::GlobalSet(output));
                output += 1;
            }
        };
        for (i, ty) in results.iter().enumerate() {
            match ty {
                V::I32 => keep(&mut f, i, &[I::I64ExtendI32S]),
                V::I64 => keep(&mut f, i, &[]),
                V::F32 => keep(&mut f, i, &[I::I32ReinterpretF32, I::I64ExtendI32S]),
                V::F64 => keep(&mut f, i, &[I::I64ReinterpretF64]),
                V::V128 => {
                    keep(&mut f, i, &[I::I64x2ExtractLane(0)]);
                    keep(&mut f, i, &[I::I64x2ExtractLane(1)]);
                }
                V::Ref(_) => unreachable!(),
            }
        }
        f.instruction(&I::End);
        Some(f)
    }

    fn drivable(&self) -> Vec<Function> {
        (0..self.functions.len() as u32).filter_map(|f| self.body(f)).collect()
    }
}

fn convert(ty: V) -> Option<ValType> {
    Some(match ty {
        V::I32 => ValType::I32,
        V::I64 => ValType::I64,
        V::F32 => ValType::F32,
        V::F64 => ValType::F64,
        V::V128 => ValType::V128,
        V::Ref(_) => return None,
    })
}

type Result<T = ()> = std::result::Result<T, Error<std::convert::Infallible>>;

impl Reencode for Drivers {
    type Error = std::convert::Infallible;

    fn parse_type_section(&mut self, out: &mut TypeSection, section: wasmparser::TypeSectionReader<'_>) -> Result {
        utils::parse_type_section(self, out, section)?;
        out.ty().function([], []);
        Ok(())
    }

    fn parse_function_section(
        &mut self,
        out: &mut FunctionSection,
        section: wasmparser::FunctionSectionReader<'_>,
    ) -> Result {
        utils::parse_function_section(self, out, section)?;
        for _ in self.drivable() {
            out.function(self.types.len() as u32);
        }
        Ok(())
    }

    fn memory_type(&mut self, ty: wasmparser::MemoryType) -> Result<wasm_encoder::MemoryType> {
        // Room for a saved stack, and a hard limit. Without one, a program that
        // calls `memory.grow` at random takes up to 4 GB.
        let minimum = ty.initial.clamp(16, MAX_PAGES);
        let maximum = Some(ty.maximum.unwrap_or(MAX_PAGES).clamp(minimum, MAX_PAGES));
        Ok(wasm_encoder::MemoryType { minimum, maximum, memory64: false, shared: false, page_size_log2: None })
    }

    fn parse_global_section(
        &mut self,
        out: &mut GlobalSection,
        section: wasmparser::GlobalSectionReader<'_>,
    ) -> Result {
        utils::parse_global_section(self, out, section)?;
        for _ in 0..OUTPUTS {
            out.global(GlobalType { val_type: ValType::I64, mutable: true, shared: false }, &ConstExpr::i64_const(0));
        }
        Ok(())
    }

    fn parse_export_section(
        &mut self,
        out: &mut ExportSection,
        section: wasmparser::ExportSectionReader<'_>,
    ) -> Result {
        utils::parse_export_section(self, out, section)?;
        for i in 0..self.drivable().len() as u32 {
            out.export(&format!("run{i}"), ExportKind::Func, self.functions.len() as u32 + i);
        }
        for i in 0..OUTPUTS {
            out.export(&format!("out{i}"), ExportKind::Global, self.globals + i);
        }
        Ok(())
    }

    fn parse_code_section(&mut self, out: &mut CodeSection, section: wasmparser::CodeSectionReader<'_>) -> Result {
        utils::parse_code_section(self, out, section)?;
        for f in self.drivable() {
            out.function(&f);
        }
        Ok(())
    }
}

fn add_drivers(wasm: &[u8]) -> Option<Vec<u8>> {
    let mut drivers = Drivers { types: Vec::new(), functions: Vec::new(), globals: 0 };
    for payload in Parser::new(0).parse_all(wasm) {
        match payload.ok()? {
            Payload::TypeSection(s) => {
                for group in s {
                    for ty in group.ok()?.into_types() {
                        drivers.types.push(match ty.composite_type.inner {
                            wasmparser::CompositeInnerType::Func(f) => {
                                Some((f.params().to_vec(), f.results().to_vec()))
                            }
                            _ => None,
                        });
                    }
                }
            }
            Payload::ImportSection(s) => {
                for import in s.into_imports() {
                    if let TypeRef::Func(ty) = import.ok()?.ty {
                        drivers.functions.push(ty);
                    }
                }
            }
            Payload::FunctionSection(s) => drivers.functions.extend(s.into_iter().flatten()),
            Payload::GlobalSection(s) => drivers.globals = s.count(),
            _ => {}
        }
    }
    let mut out = wasm_encoder::Module::new();
    drivers.parse_core_module(&mut out, Parser::new(0), wasm).ok()?;
    let out = out.finish();
    wasmparser::Validator::new_with_features(wasmparser::WasmFeatures::all()).validate_all(&out).ok()?;
    Some(out)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (folder, count, first) = (&args[1], args[2].parse::<u64>().unwrap(), args[3].parse::<u64>().unwrap());
    std::fs::create_dir_all(folder).unwrap();
    let mut written = 0;
    for seed in first..first + count {
        if let Some(wasm) = random_program(seed).and_then(|wasm| add_drivers(&wasm)) {
            let suffix = if copyable(seed) { "-copyable" } else { "" };
            std::fs::write(format!("{folder}/{seed}{suffix}.wasm"), wasm).unwrap();
            written += 1;
        }
    }
    println!("{written} programs");
}
