//! An experiment, not a feature: what would it cost to unwind the stack with wasm
//! exceptions instead of Asyncify?
//!
//! Every function that can be on a saved stack is wrapped in a handler. When the
//! kernel throws `cauldron.save`, the handler writes the function's variables to
//! the kernel's memory and throws again. Calls that return normally do nothing
//! extra, so in theory this is free until the stack is really saved.
//!
//! This is only half of the work. It can take a program apart but not continue it:
//! values on wasm's operand stack are not saved, and the code that rebuilds the
//! stack is missing. It is enough to measure the cost in normal operation, and
//! web/idea-exceptions.js shows by hand that the whole idea works.

use crate::analysis::Module;
use wasm_encoder::{BlockType, Catch, Function, Instruction as I, MemArg, MemArgTarget, ValType};

/// The wrapper around one function.
pub struct Wrapper {
    /// Local variable that says which call the function is in.
    pub place: u32,
    /// Types of all other local variables, parameters first.
    pub locals: Vec<ValType>,
    pub top: u32,
    pub tag: u32,
    pub kernel_memory: u32,
    calls: i32,
}

impl Wrapper {
    pub fn new(place: u32, locals: Vec<ValType>, top: u32, tag: u32, kernel_memory: u32) -> Self {
        Wrapper { place, locals, top, tag, kernel_memory, calls: 0 }
    }

    pub fn begin(&self, f: &mut Function, result: BlockType) {
        f.instruction(&I::Block(BlockType::Empty));
        f.instruction(&I::TryTable(result, [Catch::One { tag: self.tag, label: 0 }][..].into()));
    }

    /// Before every call: note where we are.
    pub fn before_call(&mut self, f: &mut Function) {
        self.calls += 1;
        f.instruction(&I::I32Const(self.calls));
        f.instruction(&I::LocalSet(self.place));
    }

    /// After the original body, whose final `end` has closed the handler's block.
    pub fn finish(&self, f: &mut Function) {
        f.instruction(&I::Return);
        f.instruction(&I::End);
        let mut offset = 0;
        let all = self.locals.iter().copied().chain([ValType::I32]);
        for (i, ty) in all.enumerate() {
            let arg = MemArg {
                offset,
                align: 2,
                target: MemArgTarget::Memory(self.kernel_memory),
                ordering: None,
            };
            let (store, size) = match ty {
                ValType::I32 => (I::I32Store(arg), 4),
                ValType::I64 => (I::I64Store(arg), 8),
                ValType::F32 => (I::F32Store(arg), 4),
                ValType::F64 => (I::F64Store(arg), 8),
                ValType::V128 => (I::V128Store(arg), 16),
                ValType::Ref(_) => continue,
            };
            f.instruction(&I::GlobalGet(self.top));
            f.instruction(&I::LocalGet(i as u32));
            f.instruction(&store);
            offset += size;
        }
        f.instruction(&I::GlobalGet(self.top));
        f.instruction(&I::I32Const(offset as i32));
        f.instruction(&I::I32Add);
        f.instruction(&I::GlobalSet(self.top));
        f.instruction(&I::Throw(self.tag));
        f.instruction(&I::End);
    }
}

pub fn check_possible(m: &Module) -> Result<(), String> {
    if m.sections.tags.is_some() {
        return Err("the exceptions experiment only handles programs without exceptions".into());
    }
    Ok(())
}
