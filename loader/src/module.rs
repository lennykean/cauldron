//! Reads a program. Every part of it is validated on the way.

use std::collections::{BTreeSet, HashMap};
use wasmparser::{
    CompositeInnerType, ElementItems, Encoding, ExternalKind, FuncToValidate, FuncType,
    FuncValidatorAllocations, FunctionBody, KnownCustom, Operator, OperatorsReader, Parser,
    Payload, RefType, TypeRef, ValidPayload, Validator, ValidatorResources, WasmFeatures,
};

pub type Result<T> = std::result::Result<T, String>;

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Default)]
pub struct Module<'a> {
    /// Function types by type index. `None` for other kinds of types.
    pub types: Vec<Option<FuncType>>,
    /// False if the module uses subtyping. Indirect calls can then reach
    /// functions with a different signature.
    pub exact_types: bool,
    pub func_import_names: Vec<String>,
    /// Type index of every function, imports first.
    pub func_types: Vec<u32>,
    pub memories: Vec<wasmparser::MemoryType>,
    pub memory_imports: u32,
    pub globals: Vec<wasmparser::GlobalType>,
    pub global_imports: u32,
    /// Type index of every tag, imports first.
    pub tags: Vec<u32>,
    pub tag_imports: u32,
    pub tables: u32,
    /// The first table holds functions, so signal handlers can come from there.
    pub function_table: bool,
    /// Other modules can put functions in the table, so an indirect call can
    /// lead to code that we do not see.
    pub open_table: bool,
    /// This is a dynamically loaded library.
    pub library: bool,
    pub stack_pointer: Option<StackPointer>,
    pub start: Option<u32>,
    /// Functions that an indirect call can reach.
    pub address_taken: BTreeSet<u32>,
    /// Lowest address that an active data segment writes to, if known.
    pub data_start: Option<u64>,
    pub bodies: Vec<Body<'a>>,
    /// Some function uses the older kind of exceptions.
    pub legacy_exceptions: bool,
    pub sections: Sections<'a>,
    resources: Option<(ValidatorResources, WasmFeatures)>,
}

#[derive(Default)]
pub struct Sections<'a> {
    pub types: Option<wasmparser::TypeSectionReader<'a>>,
    pub imports: Option<wasmparser::ImportSectionReader<'a>>,
    pub functions: Option<wasmparser::FunctionSectionReader<'a>>,
    pub tables: Option<wasmparser::TableSectionReader<'a>>,
    pub tags: Option<wasmparser::TagSectionReader<'a>>,
    pub globals: Option<wasmparser::GlobalSectionReader<'a>>,
    pub exports: Option<wasmparser::ExportSectionReader<'a>>,
    pub elements: Option<wasmparser::ElementSectionReader<'a>>,
    pub data_count: Option<u32>,
    pub data: Option<wasmparser::DataSectionReader<'a>>,
    pub names: Option<wasmparser::NameSectionReader<'a>>,
    /// Branch hints that the module already has: function index, then offset and value.
    pub branch_hints: HashMap<u32, HashMap<u32, u32>>,
    /// Custom sections that are copied as they are.
    pub custom: Vec<(&'a str, &'a [u8])>,
    pub dropped: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StackPointer {
    pub global: u32,
    /// True if the module names it. Otherwise it is the first mutable i32
    /// global, which is where LLVM puts it.
    pub named: bool,
}

/// What the call graph needs to know about a function.
pub struct Body<'a> {
    pub code: FunctionBody<'a>,
    pub ops: u32,
    /// Functions that it calls while it stays on the stack.
    pub calls: Vec<u32>,
    /// The same for indirect calls, by type index.
    pub indirect: Vec<u32>,
    /// Functions that take its place on the stack.
    pub tail_calls: Vec<u32>,
    pub tail_indirect: Vec<u32>,
    pub loops: Vec<Loop>,
    pub legacy_exceptions: bool,
}

#[derive(Default, Debug, Clone, Copy)]
pub struct Loop {
    pub ops: u32,
    pub calls: bool,
    pub inner: bool,
}

impl<'a> Module<'a> {
    pub fn parse(input: &'a [u8]) -> Result<Self> {
        let mut m = Module { exact_types: true, ..Default::default() };
        let mut stack_pointers: BTreeSet<u32> = BTreeSet::new();
        let mut validator = Validator::new_with_features(WasmFeatures::all());
        let mut allocations = FuncValidatorAllocations::default();
        let invalid = |e: wasmparser::BinaryReaderError| format!("the program is not valid: {e}");
        for payload in Parser::new(0).parse_all(input) {
            let payload = payload.map_err(invalid)?;
            let function = match validator.payload(&payload).map_err(invalid)? {
                ValidPayload::Func(function, _) => Some(function),
                _ => None,
            };
            match payload {
                Payload::Version { encoding: Encoding::Component, .. } => {
                    return Err("this is a component, not a module".into());
                }
                Payload::TypeSection(s) => {
                    for group in s.clone() {
                        for (_, ty) in group.map_err(err)?.into_types_and_offsets() {
                            if !ty.supertype_idxs.is_empty() || !ty.is_final {
                                m.exact_types = false;
                            }
                            m.types.push(match ty.composite_type.inner {
                                CompositeInnerType::Func(f) => Some(f),
                                _ => None,
                            });
                        }
                    }
                    m.sections.types = Some(s);
                }
                Payload::ImportSection(s) => {
                    for import in s.clone().into_imports() {
                        let import = import.map_err(err)?;
                        // A program that uses the loader's own names could get at
                        // the flags.
                        if import.module == "cauldron" {
                            return Err(format!("the program imports cauldron.{}, a reserved name", import.name));
                        }
                        match import.ty {
                            TypeRef::Func(ty) | TypeRef::FuncExact(ty) => {
                                m.func_types.push(ty);
                                m.func_import_names.push(format!("{}.{}", import.module, import.name));
                            }
                            TypeRef::Memory(ty) => {
                                m.memories.push(ty);
                                m.memory_imports += 1;
                            }
                            TypeRef::Global(ty) => {
                                if import.name == "__stack_pointer" {
                                    stack_pointers.insert(m.global_imports);
                                }
                                m.globals.push(ty);
                                m.global_imports += 1;
                            }
                            TypeRef::Table(ty) => {
                                m.function_table |= m.tables == 0 && ty.element_type == RefType::FUNCREF;
                                m.tables += 1;
                                m.open_table = true;
                            }
                            TypeRef::Tag(ty) => {
                                m.tags.push(ty.func_type_idx);
                                m.tag_imports += 1;
                            }
                        }
                    }
                    m.sections.imports = Some(s);
                }
                Payload::FunctionSection(s) => {
                    for ty in s.clone() {
                        m.func_types.push(ty.map_err(err)?);
                    }
                    m.sections.functions = Some(s);
                }
                Payload::TableSection(s) => {
                    if let (0, Some(table)) = (m.tables, s.clone().into_iter().next()) {
                        m.function_table = table.map_err(err)?.ty.element_type == RefType::FUNCREF;
                    }
                    m.tables += s.count();
                    m.sections.tables = Some(s);
                }
                Payload::MemorySection(s) => {
                    for ty in s {
                        m.memories.push(ty.map_err(err)?);
                    }
                }
                Payload::TagSection(s) => {
                    for ty in s.clone() {
                        m.tags.push(ty.map_err(err)?.func_type_idx);
                    }
                    m.sections.tags = Some(s);
                }
                Payload::GlobalSection(s) => {
                    for global in s.clone() {
                        let global = global.map_err(err)?;
                        m.globals.push(global.ty);
                        m.scan_const(global.init_expr)?;
                    }
                    m.sections.globals = Some(s);
                }
                Payload::ExportSection(s) => {
                    for export in s.clone() {
                        let export = export.map_err(err)?;
                        if export.name.starts_with("cauldron.") {
                            return Err(format!("the program exports {}, a reserved name", export.name));
                        }
                        if export.kind == ExternalKind::Global && export.name == "__stack_pointer" {
                            stack_pointers.insert(export.index);
                        }
                        m.open_table |= export.kind == ExternalKind::Table;
                    }
                    m.sections.exports = Some(s);
                }
                Payload::StartSection { func, .. } => m.start = Some(func),
                Payload::ElementSection(s) => {
                    for element in s.clone() {
                        match element.map_err(err)?.items {
                            ElementItems::Functions(items) => {
                                for f in items {
                                    m.address_taken.insert(f.map_err(err)?);
                                }
                            }
                            ElementItems::Expressions(_, items) => {
                                for e in items {
                                    m.scan_const(e.map_err(err)?)?;
                                }
                            }
                        }
                    }
                    m.sections.elements = Some(s);
                }
                Payload::DataCountSection { count, .. } => m.sections.data_count = Some(count),
                Payload::DataSection(s) => {
                    for data in s.clone() {
                        if let wasmparser::DataKind::Active { memory_index: 0, offset_expr } =
                            data.map_err(err)?.kind
                        {
                            let address = match offset_expr.get_operators_reader().read() {
                                Ok(Operator::I32Const { value }) => value as u32 as u64,
                                Ok(Operator::I64Const { value }) => value as u64,
                                _ => 0, // Depends on a global. Assume the worst.
                            };
                            m.data_start =
                                Some(m.data_start.map_or(address, |lowest| lowest.min(address)));
                        }
                    }
                    m.sections.data = Some(s);
                }
                Payload::CodeSectionStart { .. } | Payload::Version { .. } | Payload::End(_) => {}
                Payload::CodeSectionEntry(code) => {
                    let function = function.ok_or("a function without a type")?;
                    if m.resources.is_none() {
                        m.resources = Some((function.resources.clone(), function.features));
                    }
                    allocations = m.scan_body(function, code, allocations).map_err(invalid)?;
                }
                Payload::CustomSection(s) => match s.as_known() {
                    KnownCustom::Name(reader) => {
                        for part in reader.clone() {
                            if let Ok(wasmparser::Name::Global(map)) = part {
                                for naming in map.into_iter().flatten() {
                                    if naming.name == "__stack_pointer" {
                                        stack_pointers.insert(naming.index);
                                    }
                                }
                            }
                        }
                        m.sections.names = Some(reader);
                    }
                    KnownCustom::BranchHints(reader) => {
                        for function in reader {
                            let function = function.map_err(err)?;
                            let hints = m.sections.branch_hints.entry(function.func).or_default();
                            for hint in function.hints {
                                let hint = hint.map_err(err)?;
                                hints.insert(hint.func_offset, hint.taken as u32);
                            }
                        }
                    }
                    // Our own section must be the only one with this name.
                    _ if s.name() == "cauldron" => m.sections.dropped.push(s.name().into()),
                    // Positions in the code change, so old debug information would be wrong.
                    _ if s.name().starts_with(".debug_")
                        || s.name() == "sourceMappingURL"
                        || s.name() == "external_debug_info"
                        || s.name().starts_with("reloc.") =>
                    {
                        m.sections.dropped.push(s.name().into())
                    }
                    _ => {
                        m.library |= s.name() == "dylink.0";
                        m.sections.custom.push((s.name(), s.data()))
                    }
                },
                other => return Err(format!("unsupported section: {other:?}")),
            }
        }
        // The loader adds a second memory, with the flags. Nothing in the program
        // may be able to name it.
        if m.memories.len() > 1 {
            return Err("the program uses more than one memory".into());
        }
        // A name for a global that does not exist must not lead us astray.
        stack_pointers.retain(|&g| {
            m.globals.get(g as usize).is_some_and(|g| g.mutable && g.content_type == wasmparser::ValType::I32)
        });
        m.stack_pointer = stack_pointers
            .first()
            .map(|&global| StackPointer { global, named: true })
            .or_else(|| {
                let global = m.globals.iter().position(|g| {
                    g.mutable && !g.shared && g.content_type == wasmparser::ValType::I32
                })? as u32;
                Some(StackPointer { global, named: false })
            });
        Ok(m)
    }

    pub fn func_imports(&self) -> u32 {
        self.func_import_names.len() as u32
    }

    /// The type of a function, imports first.
    pub fn func_type(&self, function: u32) -> &FuncType {
        self.type_at(self.func_types[function as usize])
    }

    pub fn type_at(&self, index: u32) -> &FuncType {
        self.types[index as usize].as_ref().expect("the program is valid")
    }

    /// Goes through a function once more, with its types. `index` starts at the
    /// first function that the module defines.
    pub fn validator(&self, index: usize) -> wasmparser::FuncValidator<ValidatorResources> {
        let (resources, features) = self.resources.clone().expect("the module has code");
        let index = self.func_imports() + index as u32;
        FuncToValidate { resources, index, ty: self.func_types[index as usize], features }
            .into_validator(Default::default())
    }

    fn scan_const(&mut self, expr: wasmparser::ConstExpr<'_>) -> Result<()> {
        let mut ops = expr.get_operators_reader();
        while !ops.eof() {
            if let Operator::RefFunc { function_index } = ops.read().map_err(err)? {
                self.address_taken.insert(function_index);
            }
        }
        Ok(())
    }

    fn scan_body(
        &mut self,
        function: FuncToValidate<ValidatorResources>,
        code: FunctionBody<'a>,
        allocations: FuncValidatorAllocations,
    ) -> std::result::Result<FuncValidatorAllocations, wasmparser::BinaryReaderError> {
        let mut validator = function.into_validator(allocations);
        let mut reader = code.get_binary_reader();
        validator.read_locals(&mut reader)?;
        let mut body = Body {
            code: code.clone(),
            ops: 0,
            calls: Vec::new(),
            indirect: Vec::new(),
            tail_calls: Vec::new(),
            tail_indirect: Vec::new(),
            loops: Vec::new(),
            legacy_exceptions: false,
        };
        // For every open block: the loop it opened, if it is one.
        let mut open: Vec<Option<usize>> = vec![None];
        let mut enclosing: Vec<usize> = Vec::new();
        let mut ops = OperatorsReader::new(reader);
        while !ops.eof() {
            let (op, offset) = ops.read_with_offset()?;
            validator.op(offset, &op)?;
            body.ops += 1;
            for &l in &enclosing {
                body.loops[l].ops += 1;
            }
            let mut call = true;
            match op {
                Operator::Call { function_index } => body.calls.push(function_index),
                Operator::ReturnCall { function_index } => body.tail_calls.push(function_index),
                Operator::CallIndirect { type_index, .. } | Operator::CallRef { type_index } => {
                    body.indirect.push(type_index)
                }
                Operator::ReturnCallIndirect { type_index, .. }
                | Operator::ReturnCallRef { type_index } => body.tail_indirect.push(type_index),
                _ => call = false,
            }
            if call {
                for &l in &enclosing {
                    body.loops[l].calls = true;
                }
                continue;
            }
            match op {
                Operator::Loop { .. } => {
                    for &l in &enclosing {
                        body.loops[l].inner = true;
                    }
                    enclosing.push(body.loops.len());
                    open.push(Some(body.loops.len()));
                    body.loops.push(Loop::default());
                }
                Operator::Block { .. } | Operator::If { .. } | Operator::TryTable { .. } => {
                    open.push(None)
                }
                Operator::Try { .. } => {
                    body.legacy_exceptions = true;
                    open.push(None)
                }
                Operator::End | Operator::Delegate { .. } => {
                    if let Some(Some(_)) = open.pop() {
                        enclosing.pop();
                    }
                }
                Operator::RefFunc { function_index } => {
                    self.address_taken.insert(function_index);
                }
                _ => {}
            }
        }
        ops.finish()?;
        for list in [&mut body.calls, &mut body.indirect, &mut body.tail_calls, &mut body.tail_indirect] {
            list.sort_unstable();
            list.dedup();
        }
        self.legacy_exceptions |= body.legacy_exceptions;
        self.bodies.push(body);
        Ok(validator.into_allocations())
    }
}
