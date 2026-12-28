//! Writes a module with one function for every instruction, for
//! cpu/test/instructions.ts: it compares their names with another tool's.
use std::io::Write;
use wasm::{Code, Immediate, Limits, Module, op};

fn main() {
    let mut module = Module::new();
    let types: Vec<u32> = op::ALL
        .iter()
        .map(|op| {
            let signature = op.signature();
            module.function_type(signature.takes, signature.returns.as_slice())
        })
        .collect();
    module.import_memory("env", "memory", Limits { min: 1, max: Some(1), shared: true });
    for (op, ty) in op::ALL.iter().zip(types) {
        let signature = op.signature();
        let mut code = Code::new(signature.takes.len() as u32);
        for i in 0..signature.takes.len() {
            code.local_get(i as u32);
        }
        match signature.immediate {
            Immediate::Shuffle => code.shuffle(0x0F0E0D0C_0B0A0908_07060504_03020100),
            _ => code.any(*op, 0, 8, 1),
        }
        let function = module.function(ty, &code);
        module.export_function(op.name(), function);
    }
    let mut bytes = Vec::new();
    module.finish(&mut bytes);
    std::io::stdout().write_all(&bytes).unwrap();
}
