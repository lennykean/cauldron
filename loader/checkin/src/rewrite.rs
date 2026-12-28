//! Writes the module again, with the checks and the kernel's helpers added.

use crate::analysis::{Module, Plan, Signatures};
use crate::idea::{self, Wrapper};
use crate::options::{FlagPlace, FlagRead, Names, Options};
use std::borrow::Cow;
use std::convert::Infallible;
use std::fmt::Write as _;
use wasm_encoder::reencode::{Error, Reencode};
use wasm_encoder::{
    BlockType, BranchHint, BranchHints, CodeSection, CustomSection, EntityType, ExportKind,
    ExportSection, Function, FunctionSection, ImportSection, Instruction as I, MemArg,
    MemArgTarget, NameMap, NameSection, ValType,
};
use wasmparser::{Operator, Validator, WasmFeatures};

pub struct Output {
    pub wasm: Vec<u8>,
    /// What was done, as JSON.
    pub report: String,
}

type Result<T> = std::result::Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Renumbers functions and globals to make room for our imports, and shares
/// the program's memory if that was asked for.
struct Renumber {
    func_imports: u32,
    added_funcs: u32,
    global_imports: u32,
    added_globals: u32,
    share: Option<u32>,
}

impl Reencode for Renumber {
    type Error = Infallible;

    fn function_index(&mut self, f: u32) -> std::result::Result<u32, Error> {
        Ok(if f < self.func_imports { f } else { f + self.added_funcs })
    }

    fn global_index(&mut self, g: u32) -> std::result::Result<u32, Error> {
        Ok(if g < self.global_imports { g } else { g + self.added_globals })
    }

    fn memory_type(
        &mut self,
        ty: wasmparser::MemoryType,
    ) -> std::result::Result<wasm_encoder::MemoryType, Error> {
        let mut out = wasm_encoder::MemoryType {
            minimum: ty.initial,
            maximum: ty.maximum,
            memory64: ty.memory64,
            shared: ty.shared,
            page_size_log2: ty.page_size_log2,
        };
        if let Some(limit) = self.share {
            out.shared = true;
            out.maximum = Some(out.maximum.unwrap_or(limit as u64).max(out.minimum));
        }
        Ok(out)
    }
}

#[derive(Default)]
struct Counts {
    entry: u32,
    indirect: u32,
    loops: u32,
    strided: u32,
    grow: u32,
}

struct Checks<'o> {
    opts: &'o Options,
    checkin: u32,
    poll: u32,
    grow: u32,
    kernel_memory: u32,
    flag_global: u32,
    counts: Counts,
}

impl Checks<'_> {
    fn memarg(&self, offset: u64, align: u32, memory: u32) -> MemArg {
        MemArg { offset, align, target: MemArgTarget::Memory(memory), ordering: None }
    }

    /// `if (flag) checkin()`
    fn inline(&self, f: &mut Function, hints: &mut Vec<BranchHint>, wrapper: Option<&mut Wrapper>) {
        let (memory, offset) = match self.opts.flag {
            FlagPlace::Auto => unreachable!("settled before"),
            FlagPlace::Program { address } => {
                f.instruction(&I::I32Const(0));
                (0, address as u64)
            }
            FlagPlace::Private => {
                f.instruction(&I::I32Const(0));
                (self.kernel_memory, 0)
            }
            FlagPlace::Kernel => {
                f.instruction(&I::GlobalGet(self.flag_global));
                (self.kernel_memory, 0)
            }
        };
        f.instruction(&match self.opts.read {
            FlagRead::AtomicByte => I::I32AtomicLoad8U(self.memarg(offset, 0, memory)),
            FlagRead::AtomicWord => I::I32AtomicLoad(self.memarg(offset, 2, memory)),
            FlagRead::Plain => I::I32Load(self.memarg(offset, 2, memory)),
        });
        self.unlikely_if(f, hints);
        if let Some(wrapper) = wrapper {
            wrapper.before_call(f);
        }
        f.instruction(&I::Call(self.checkin));
        f.instruction(&I::End);
    }

    fn unlikely_if(&self, f: &mut Function, hints: &mut Vec<BranchHint>) {
        if self.opts.hints {
            hints.push(BranchHint {
                branch_func_offset: f.byte_len() as u32,
                branch_hint_value: 0,
            });
        }
        f.instruction(&I::If(BlockType::Empty));
    }

    fn check(&self, f: &mut Function, hints: &mut Vec<BranchHint>, wrapper: Option<&mut Wrapper>) {
        if self.opts.outline {
            f.instruction(&I::Call(self.poll));
        } else {
            self.inline(f, hints, wrapper);
        }
    }
}

pub fn instrument(input: &[u8], opts: &Options) -> Result<Output> {
    // This protects the kernel. An index that is out of range in the program could
    // otherwise refer to something that we add. `i32.store` to memory 1 is invalid
    // in a program with one memory, but would write to the kernel's memory here.
    Validator::new_with_features(WasmFeatures::all())
        .validate_all(input)
        .map_err(|e| format!("the program is not valid: {e}"))?;
    let m = Module::parse(input)?;
    refuse_reserved_names(&m)?;
    let opts = &settle_flag(&m, opts)?;
    let plan = Plan::new(&m, opts);
    let signatures = Signatures::new(&m);
    let s = &m.sections;

    // Index numbers after our additions.
    let imports = m.func_imports();
    let checkin = imports;
    let grow = imports + 1;
    let added_funcs = 1 + opts.grow as u32;
    let added_globals = (opts.flag == FlagPlace::Kernel) as u32;
    let kernel_memory = m.memories.len() as u32;
    let first_helper = imports + added_funcs + m.bodies.len() as u32;
    let mut map = Renumber {
        func_imports: imports,
        added_funcs,
        global_imports: m.global_imports,
        added_globals,
        share: opts.share,
    };

    let mut module = wasm_encoder::Module::new();
    // Dynamic linking information has to come first.
    for (name, data) in s.custom.iter().filter(|(name, _)| *name == "dylink.0") {
        module.section(&CustomSection { name: Cow::Borrowed(name), data: Cow::Borrowed(data) });
    }

    // Types
    let mut types = wasm_encoder::TypeSection::new();
    if let Some(section) = s.types.clone() {
        map.parse_type_section(&mut types, section).map_err(err)?;
    }
    let mut next_type = m.types.len() as u32;
    let mut add_type = |params: &[ValType], results: &[ValType]| {
        types.ty().function(params.iter().copied(), results.iter().copied());
        next_type += 1;
        next_type - 1
    };
    let nothing = add_type(&[], &[]);
    let one = add_type(&[ValType::I32], &[]);
    let two = add_type(&[ValType::I32, ValType::I32], &[]);
    let grow_type = add_type(&[ValType::I32], &[ValType::I32]);
    module.section(&types);

    // Imports. Memories that the program defines become imports, so that the
    // kernel can create them and so that they keep their numbers.
    let mut section = ImportSection::new();
    if let Some(reader) = s.imports.clone() {
        map.parse_import_section(&mut section, reader).map_err(err)?;
    }
    section.import("cauldron", "checkin", EntityType::Function(nothing));
    if opts.grow {
        section.import("cauldron", "grow", EntityType::Function(grow_type));
    }
    let mut memories = Vec::new();
    for (i, ty) in m.memories.iter().enumerate() {
        let ty_out = map.memory_type(*ty).map_err(err)?;
        if i as u32 >= m.memory_imports {
            let name = if i == 0 { "memory".to_string() } else { format!("memory{i}") };
            section.import("cauldron", &name, EntityType::Memory(ty_out));
        }
        memories.push(ty_out);
    }
    section.import(
        "cauldron",
        "kernel_memory",
        EntityType::Memory(wasm_encoder::MemoryType {
            // The kernel decides how large it is.
            minimum: 1,
            maximum: Some(65536),
            memory64: false,
            shared: true,
            page_size_log2: None,
        }),
    );
    if opts.idea_exceptions {
        idea::check_possible(&m)?;
        section.import(
            "cauldron",
            "save",
            EntityType::Tag(wasm_encoder::TagType {
                kind: wasm_encoder::TagKind::Exception,
                func_type_idx: nothing,
            }),
        );
    }
    if added_globals > 0 {
        section.import(
            "cauldron",
            "flag",
            EntityType::Global(wasm_encoder::GlobalType {
                val_type: ValType::I32,
                mutable: false,
                shared: false,
            }),
        );
    }
    module.section(&section);

    // The kernel's helper functions
    let mut helpers = Helpers { first: first_helper, types: Vec::new(), code: Vec::new(), exports: Vec::new() };
    let mut checks = Checks {
        opts,
        checkin,
        poll: 0,
        grow,
        kernel_memory,
        flag_global: m.global_imports,
        counts: Counts::default(),
    };
    let mut hint_section: Vec<(u32, Vec<BranchHint>)> = Vec::new();
    if opts.outline {
        let mut f = Function::new([]);
        let mut hints = Vec::new();
        checks.inline(&mut f, &mut hints, None);
        f.instruction(&I::End);
        checks.poll = helpers.add(nothing, f, None);
        hint_section.push((checks.poll, hints));
    }
    let mut saved_globals = Vec::new();
    let mut unsaved_globals = Vec::new();
    let mut on_saved_stack: Vec<u32> =
        plan.on_saved_stack.iter().map(|f| f + imports + added_funcs).collect();
    if opts.state {
        saved_globals = add_state_helpers(
            &m,
            &mut map,
            &mut helpers,
            kernel_memory,
            one,
            &mut unsaved_globals,
        )?;
        if m.tables > 0 {
            if let Some(sp) = m.stack_pointer {
                let sp = map.global_index(sp.global).map_err(err)?;
                let index = helpers.add(two, run_handler(sp, one, opts.red_zone), Some("cauldron.run_handler"));
                // A handler can save the stack too, for example by calling fork.
                let handler = |f: &u32| {
                    let ty = &m.types[m.func_types[(f + imports) as usize] as usize];
                    ty.as_ref().is_some_and(|t| {
                        t.params() == [wasmparser::ValType::I32] && t.results().is_empty()
                    }) && m.address_taken.contains(&(f + imports))
                };
                if plan.on_saved_stack.iter().any(handler) {
                    on_saved_stack.push(index);
                }
            }
        }
    }

    // Functions and tables
    let mut section = FunctionSection::new();
    if let Some(reader) = s.functions.clone() {
        map.parse_function_section(&mut section, reader).map_err(err)?;
    }
    for &ty in &helpers.types {
        section.function(ty);
    }
    module.section(&section);
    if let Some(reader) = s.tables.clone() {
        let mut section = wasm_encoder::TableSection::new();
        map.parse_table_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }

    // Tags and globals
    if let Some(reader) = s.tags.clone() {
        let mut section = wasm_encoder::TagSection::new();
        map.parse_tag_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }
    if s.globals.is_some() || opts.idea_exceptions {
        let mut section = wasm_encoder::GlobalSection::new();
        if let Some(reader) = s.globals.clone() {
            map.parse_global_section(&mut section, reader).map_err(err)?;
        }
        if opts.idea_exceptions {
            let ty = wasm_encoder::GlobalType { val_type: ValType::I32, mutable: true, shared: false };
            section.global(ty, &wasm_encoder::ConstExpr::i32_const(0));
        }
        module.section(&section);
    }

    // Exports
    let mut section = ExportSection::new();
    if let Some(reader) = s.exports.clone() {
        map.parse_export_section(&mut section, reader).map_err(err)?;
    }
    // Binaryen finds the memory for the saved stack by this name.
    section.export("cauldron.kernel_memory", ExportKind::Memory, kernel_memory);
    if opts.idea_exceptions {
        section.export("cauldron.top", ExportKind::Global, m.globals.len() as u32 + added_globals);
    }
    for (name, index) in &helpers.exports {
        section.export(name, ExportKind::Func, *index);
    }
    // The start function would run before the kernel can use the instance's
    // exports, and again in every forked copy. The kernel calls it instead.
    if let (Some(start), true) = (m.start, opts.state) {
        let index = map.function_index(start).map_err(err)?;
        section.export("cauldron.start", ExportKind::Func, index);
    }
    module.section(&section);

    if let (Some(start), false) = (m.start, opts.state) {
        let function_index = map.function_index(start).map_err(err)?;
        module.section(&wasm_encoder::StartSection { function_index });
    }

    if let Some(reader) = s.elements.clone() {
        let mut section = wasm_encoder::ElementSection::new();
        map.parse_element_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }
    if let Some(count) = s.data_count {
        module.section(&wasm_encoder::DataCountSection { count });
    }

    // Code. Branch hints refer to positions in it and have to come before it.
    let mut code = CodeSection::new();
    for (i, body) in m.code.iter().enumerate() {
        let index = map.function_index(imports + i as u32).map_err(err)?;
        let (function, hints) =
            rewrite_body(&m, &plan, &signatures, &mut map, &mut checks, i as u32, body)?;
        code.function(&function);
        if !hints.is_empty() {
            hint_section.push((index, hints));
        }
    }
    for f in &helpers.code {
        code.function(f);
    }
    hint_section.sort_by_key(|(index, _)| *index);
    if !hint_section.is_empty() {
        let mut section = BranchHints::new();
        for (index, hints) in hint_section {
            section.function_hints(index, hints);
        }
        module.section(&section);
    }
    module.section(&code);

    if let Some(reader) = s.data.clone() {
        let mut section = wasm_encoder::DataSection::new();
        map.parse_data_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }

    // Names and other custom sections
    match opts.names {
        Names::Strip => {}
        Names::Index => {
            let mut names = NameMap::new();
            for f in 0..first_helper + helpers.code.len() as u32 {
                names.append(f, &format!("f{f}"));
            }
            let mut section = NameSection::new();
            section.functions(&names);
            module.section(&section);
        }
        Names::Keep => {
            if let Some(reader) = s.names.clone() {
                module.section(&names_with_helpers(&mut map, reader, imports, opts, &helpers)?);
            }
        }
    }
    for (name, data) in s.custom.iter().filter(|(name, _)| *name != "dylink.0") {
        module.section(&CustomSection { name: Cow::Borrowed(name), data: Cow::Borrowed(data) });
    }

    let memory = |m: &wasm_encoder::MemoryType| {
        let maximum = m.maximum.map_or("null".to_string(), |v| v.to_string());
        format!("{{\"min\":{},\"max\":{maximum},\"shared\":{}}}", m.minimum, m.shared)
    };
    let meta = format!(
        "{{\"version\":1,\"memory\":{},\"memoryImported\":{},\"flag\":\"{}\",\"globalsBytes\":{}}}",
        memories.first().map_or("null".into(), memory),
        m.memory_imports > 0,
        match opts.flag {
            FlagPlace::Auto => unreachable!("settled before"),
            FlagPlace::Program { address } => format!("program:{address}"),
            FlagPlace::Kernel => "kernel".into(),
            FlagPlace::Private => "private".into(),
        },
        saved_globals.len() * 16,
    );
    module.section(&CustomSection {
        name: Cow::Borrowed("cauldron"),
        data: Cow::Borrowed(meta.as_bytes()),
    });

    let wasm = module.finish();
    if opts.validate {
        Validator::new_with_features(WasmFeatures::all())
            .validate_all(&wasm)
            .map_err(|e| format!("the result is not valid: {e}"))?;
    }

    let c = &checks.counts;
    let mut report = String::new();
    let _ = write!(
        report,
        "{{\"bytesIn\":{},\"bytesOut\":{},\"functions\":{},\"loops\":{},\"checks\":{{\"entry\":{},\"loop\":{},\"strided\":{},\"indirect\":{}}},\"grow\":{},\"stackPointer\":{},\"savedGlobals\":{:?},\"unsavedGlobals\":{:?},\"droppedSections\":{:?},\"meta\":{meta},\"onSavedStack\":{:?}}}",
        input.len(),
        wasm.len(),
        m.bodies.len(),
        m.bodies.iter().map(|b| b.loops.len()).sum::<usize>(),
        c.entry,
        c.loops,
        c.strided,
        c.indirect,
        c.grow,
        m.stack_pointer.map_or("null".into(), |sp| format!(
            "{{\"global\":{},\"named\":{}}}",
            sp.global, sp.named
        )),
        saved_globals,
        unsaved_globals,
        s.dropped,
        on_saved_stack,
    );
    Ok(Output { wasm, report })
}

/// A program that uses the loader's own names could get at the kernel's memory:
/// directly, or by telling Asyncify where to write.
fn refuse_reserved_names(m: &Module) -> Result<()> {
    if let Some(imports) = m.sections.imports.clone() {
        for import in imports.into_imports() {
            let import = import.map_err(err)?;
            if ["cauldron", "asyncify"].contains(&import.module) {
                return Err(format!("the program imports {}.{}, a reserved name", import.module, import.name));
            }
        }
    }
    if let Some(exports) = m.sections.exports.clone() {
        for export in exports {
            let name = export.map_err(err)?.name;
            if name.starts_with("cauldron.") || name.starts_with("asyncify_") {
                return Err(format!("the program exports {name}, a reserved name"));
            }
        }
    }
    Ok(())
}

/// Decides where the flag goes, and makes the program's memory shared if it goes there.
fn settle_flag(m: &Module, opts: &Options) -> Result<Options> {
    let possible = |address: u32| {
        let end = address as u64 + 4;
        match m.memories.first() {
            None => Err("the program has no memory".to_string()),
            Some(ty) if ty.memory64 => Err("the program uses 64-bit memory".into()),
            Some(ty) if ty.initial << ty.page_size_log2.unwrap_or(16) < end => {
                Err("the program's memory starts out too small".into())
            }
            Some(_) if m.data_start.is_some_and(|start| start < end) => {
                Err(format!("the program's own data covers address {address}"))
            }
            Some(_) => Ok(()),
        }
    };
    let mut opts = opts.clone();
    match opts.flag {
        FlagPlace::Auto if possible(0).is_ok() => opts.flag = FlagPlace::Program { address: 0 },
        FlagPlace::Auto => opts.flag = FlagPlace::Kernel,
        FlagPlace::Program { address } => possible(address)?,
        FlagPlace::Kernel | FlagPlace::Private => {}
    }
    if let FlagPlace::Program { .. } = opts.flag {
        opts.share = opts.share.or(Some(65536));
    }
    Ok(opts)
}

struct Helpers {
    first: u32,
    types: Vec<u32>,
    code: Vec<Function>,
    exports: Vec<(&'static str, u32)>,
}

impl Helpers {
    fn add(&mut self, ty: u32, code: Function, export: Option<&'static str>) -> u32 {
        let index = self.first + self.code.len() as u32;
        self.types.push(ty);
        self.code.push(code);
        self.exports.extend(export.map(|name| (name, index)));
        index
    }
}

/// `save_globals(address)` copies the program's mutable globals into the kernel's
/// memory, 16 bytes for each, and `restore_globals(address)` copies them back.
fn add_state_helpers(
    m: &Module,
    map: &mut Renumber,
    helpers: &mut Helpers,
    kernel_memory: u32,
    one: u32,
    unsaved: &mut Vec<u32>,
) -> Result<Vec<u32>> {
    let mut save = Function::new([]);
    let mut restore = Function::new([]);
    let mut offset = 0;
    let mut saved = Vec::new();
    for (i, global) in m.globals.iter().enumerate().filter(|(_, g)| g.mutable) {
        use wasmparser::ValType as V;
        let g = map.global_index(i as u32).map_err(err)?;
        let arg = |align| MemArg { offset, align, target: MemArgTarget::Memory(kernel_memory), ordering: None };
        let (store, load) = match global.content_type {
            V::I32 => (I::I32Store(arg(2)), I::I32Load(arg(2))),
            V::I64 => (I::I64Store(arg(3)), I::I64Load(arg(3))),
            V::F32 => (I::F32Store(arg(2)), I::F32Load(arg(2))),
            V::F64 => (I::F64Store(arg(3)), I::F64Load(arg(3))),
            V::V128 => (I::V128Store(arg(4)), I::V128Load(arg(4))),
            // References cannot be written to memory.
            V::Ref(_) => {
                unsaved.push(i as u32);
                continue;
            }
        };
        save.instruction(&I::LocalGet(0)).instruction(&I::GlobalGet(g)).instruction(&store);
        restore.instruction(&I::LocalGet(0)).instruction(&load).instruction(&I::GlobalSet(g));
        saved.push(i as u32);
        offset += 16;
    }
    save.instruction(&I::End);
    restore.instruction(&I::End);
    helpers.add(one, save, Some("cauldron.save_globals"));
    helpers.add(one, restore, Some("cauldron.restore_globals"));
    Ok(saved)
}

/// `run_handler(function, signal)` calls a signal handler. It moves the stack
/// pointer past the red zone first, and puts it back afterwards.
fn run_handler(stack_pointer: u32, handler_type: u32, red_zone: u32) -> Function {
    let mut f = Function::new([(1, ValType::I32)]);
    f.instruction(&I::GlobalGet(stack_pointer))
        .instruction(&I::LocalTee(2))
        .instruction(&I::I32Const(red_zone as i32))
        .instruction(&I::I32Sub)
        .instruction(&I::I32Const(-16))
        .instruction(&I::I32And)
        .instruction(&I::GlobalSet(stack_pointer))
        .instruction(&I::LocalGet(1))
        .instruction(&I::LocalGet(0))
        .instruction(&I::CallIndirect { type_index: handler_type, table_index: 0 })
        .instruction(&I::LocalGet(2))
        .instruction(&I::GlobalSet(stack_pointer))
        .instruction(&I::End);
    f
}

fn rewrite_body(
    m: &Module,
    plan: &Plan,
    signatures: &Signatures,
    map: &mut Renumber,
    checks: &mut Checks<'_>,
    index: u32,
    body: &wasmparser::FunctionBody<'_>,
) -> Result<(Function, Vec<BranchHint>)> {
    let opts = checks.opts;
    let info = &m.bodies[index as usize];
    let strided = |l: usize| {
        let l = &info.loops[l];
        opts.stride > 0 && !l.calls && !l.inner && l.ops <= opts.stride_max_ops
    };

    let mut locals = Vec::new();
    let mut local_count = {
        let ty = m.func_types[(m.func_imports() + index) as usize];
        let ty = m.types[ty as usize].as_ref().ok_or("a function has no function type")?;
        ty.params().len() as u32
    };
    for group in body.get_locals_reader().map_err(err)? {
        let (count, ty) = group.map_err(err)?;
        locals.push((count, map.val_type(ty).map_err(err)?));
        local_count += count;
    }
    let counter = local_count;
    if plan.loops && (0..info.loops.len()).any(strided) {
        locals.push((1, ValType::I32));
        local_count += 1;
    }
    let ty = m.types[m.func_types[(m.func_imports() + index) as usize] as usize].as_ref();
    let results = ty.map_or(&[][..], |ty| ty.results());
    let mut wrapper = None;
    if opts.idea_exceptions && plan.on_saved_stack.contains(&index) && results.len() < 2 {
        let mut types = Vec::new();
        for param in ty.unwrap().params() {
            types.push(map.val_type(*param).map_err(err)?);
        }
        for (count, ty) in &locals {
            types.extend(std::iter::repeat_n(*ty, *count as usize));
        }
        locals.push((1, ValType::I32));
        let top = m.globals.len() as u32 + map.added_globals;
        wrapper = Some(Wrapper::new(local_count, types, top, 0, checks.kernel_memory));
    }

    let mut f = Function::new(locals);
    let mut hints = Vec::new();
    let old_hints = m.sections.branch_hints.get(&(m.func_imports() + index));
    let body_start = body.range().start;
    if let Some(wrapper) = &wrapper {
        let result = match results {
            [] => BlockType::Empty,
            [ty, ..] => BlockType::Result(map.val_type(*ty).map_err(err)?),
        };
        wrapper.begin(&mut f, result);
    }
    if plan.entry.contains(&index) {
        checks.counts.entry += 1;
        checks.check(&mut f, &mut hints, wrapper.as_mut());
    }
    let mut next_loop = 0;
    let mut reader = body.get_operators_reader().map_err(err)?;
    while !reader.eof() {
        let (op, offset) = reader.read_with_offset().map_err(err)?;
        if let Some(value) = old_hints.and_then(|h| h.get(&((offset - body_start) as u32))) {
            hints.push(BranchHint {
                branch_func_offset: f.byte_len() as u32,
                branch_hint_value: *value,
            });
        }
        match op {
            Operator::Loop { .. } if plan.loops => {
                let stride = strided(next_loop);
                next_loop += 1;
                checks.counts.loops += 1;
                if stride {
                    checks.counts.strided += 1;
                    f.instruction(&I::I32Const(opts.stride as i32));
                    f.instruction(&I::LocalSet(counter));
                }
                f.instruction(&map.instruction(op).map_err(err)?);
                if stride {
                    f.instruction(&I::LocalGet(counter));
                    f.instruction(&I::I32Const(1));
                    f.instruction(&I::I32Sub);
                    f.instruction(&I::LocalTee(counter));
                    f.instruction(&I::I32Eqz);
                    checks.unlikely_if(&mut f, &mut hints);
                    f.instruction(&I::I32Const(opts.stride as i32));
                    f.instruction(&I::LocalSet(counter));
                    checks.check(&mut f, &mut hints, wrapper.as_mut());
                    f.instruction(&I::End);
                } else {
                    checks.check(&mut f, &mut hints, wrapper.as_mut());
                }
            }
            Operator::CallIndirect { type_index, .. }
            | Operator::ReturnCallIndirect { type_index, .. }
            | Operator::CallRef { type_index }
            | Operator::ReturnCallRef { type_index }
                if plan.indirect.contains(&(index, signatures.of(type_index))) =>
            {
                checks.counts.indirect += 1;
                checks.check(&mut f, &mut hints, wrapper.as_mut());
                if let Some(wrapper) = &mut wrapper {
                    wrapper.before_call(&mut f);
                }
                f.instruction(&map.instruction(op).map_err(err)?);
            }
            Operator::MemoryGrow { mem: 0 } if opts.grow && !m.memories[0].memory64 => {
                checks.counts.grow += 1;
                f.instruction(&I::Call(checks.grow));
            }
            _ => {
                if let (Some(wrapper), Operator::Call { .. } | Operator::CallIndirect { .. }) =
                    (&mut wrapper, &op)
                {
                    wrapper.before_call(&mut f);
                }
                f.instruction(&map.instruction(op).map_err(err)?);
            }
        }
    }
    if let Some(wrapper) = &wrapper {
        wrapper.finish(&mut f);
    }
    Ok((f, hints))
}

/// Keeps the program's names and adds ours, in index order.
fn names_with_helpers(
    map: &mut Renumber,
    reader: wasmparser::NameSectionReader<'_>,
    imports: u32,
    opts: &Options,
    helpers: &Helpers,
) -> Result<NameSection> {
    let mut section = NameSection::new();
    for part in reader {
        match part.map_err(err)? {
            wasmparser::Name::Function(old) => {
                let mut names: Vec<(u32, String)> = vec![(imports, "cauldron.checkin".into())];
                if opts.grow {
                    names.push((imports + 1, "cauldron.grow".into()));
                }
                for naming in old {
                    let naming = naming.map_err(err)?;
                    let index = map.function_index(naming.index).map_err(err)?;
                    names.push((index, naming.name.into()));
                }
                names.extend(helpers.exports.iter().map(|(n, i)| (*i, n.to_string())));
                names.sort_by_key(|(i, _)| *i);
                let mut out = NameMap::new();
                for (index, name) in names {
                    out.append(index, &name);
                }
                section.functions(&out);
            }
            other => map.parse_custom_name_subsection(&mut section, other).map_err(err)?,
        }
    }
    Ok(section)
}
