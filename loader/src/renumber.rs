//! Our imports come before the program's own functions, globals and tags, so
//! those get new numbers.

use crate::module::Module;
use std::collections::HashMap;
use std::convert::Infallible;
use wasm_encoder::reencode::{Error, Reencode, utils};

type Result<T> = std::result::Result<T, Error<Infallible>>;

pub struct Renumber {
    pub func_imports: u32,
    pub added_funcs: u32,
    pub global_imports: u32,
    pub added_globals: u32,
    pub tag_imports: u32,
    pub added_tags: u32,
    /// Makes the program's memory shared.
    pub share: bool,
    /// Functions that references should point to instead of an import
    pub wrappers: HashMap<u32, u32>,
}

impl Renumber {
    pub fn new(m: &Module) -> Self {
        Renumber {
            func_imports: m.func_imports(),
            added_funcs: 0,
            global_imports: m.global_imports,
            added_globals: 0,
            tag_imports: m.tag_imports,
            added_tags: 0,
            share: false,
            wrappers: HashMap::new(),
        }
    }

    pub fn function(&self, f: u32) -> u32 {
        if f < self.func_imports { f } else { f + self.added_funcs }
    }

    pub fn global(&self, g: u32) -> u32 {
        if g < self.global_imports { g } else { g + self.added_globals }
    }

    pub fn tag(&self, t: u32) -> u32 {
        if t < self.tag_imports { t } else { t + self.added_tags }
    }

    /// For pointers to functions. Calls use `function`.
    fn reference(&self, f: u32) -> u32 {
        self.wrappers.get(&f).copied().unwrap_or_else(|| self.function(f))
    }
}

impl Reencode for Renumber {
    type Error = Infallible;

    fn function_index(&mut self, f: u32) -> Result<u32> {
        Ok(self.function(f))
    }

    fn global_index(&mut self, g: u32) -> Result<u32> {
        Ok(self.global(g))
    }

    fn tag_index(&mut self, t: u32) -> Result<u32> {
        Ok(self.tag(t))
    }

    fn memory_type(&mut self, ty: wasmparser::MemoryType) -> Result<wasm_encoder::MemoryType> {
        let mut out = wasm_encoder::MemoryType {
            minimum: ty.initial,
            maximum: ty.maximum,
            memory64: ty.memory64,
            shared: ty.shared,
            page_size_log2: ty.page_size_log2,
        };
        if self.share {
            out.shared = true;
            out.maximum = Some(out.maximum.unwrap_or(65536).max(out.minimum));
        }
        Ok(out)
    }

    fn instruction<'a>(&mut self, op: wasmparser::Operator<'a>) -> Result<wasm_encoder::Instruction<'a>> {
        match op {
            wasmparser::Operator::RefFunc { function_index } => {
                Ok(wasm_encoder::Instruction::RefFunc(self.reference(function_index)))
            }
            op => utils::instruction(self, op),
        }
    }

    fn element_items<'a>(&mut self, items: wasmparser::ElementItems<'a>) -> Result<wasm_encoder::Elements<'a>> {
        match items {
            wasmparser::ElementItems::Functions(items) => {
                let functions: std::result::Result<Vec<u32>, _> =
                    items.into_iter().map(|f| f.map(|f| self.reference(f))).collect();
                Ok(wasm_encoder::Elements::Functions(functions?.into()))
            }
            items => utils::element_items(self, items),
        }
    }
}
