//! Puts the changed module together.

use crate::emit::{Added, Code, Emitter, Layout, STACK_MEMORY, Types, Version, memarg};
use crate::module::{Module, Result, err};
use crate::options::{FlagPlace, Names, Options, Saver};
use crate::plan::Plan;
use crate::renumber::Renumber;
use crate::scan::{self, PlaceKind, Scan, Small};
use std::borrow::Cow;
use std::fmt::Write as _;
use wasm_encoder::reencode::Reencode;
use wasm_encoder::{
    BlockType, BranchHint, BranchHints, Catch, CodeSection, CustomSection, EntityType, ExportKind,
    ExportSection, FunctionSection, ImportSection, Instruction as I, NameMap, NameSection, ValType,
};
use wasmparser::{Operator, ValType as V, Validator, WasmFeatures};

pub struct Output {
    pub wasm: Vec<u8>,
    /// What was done, as JSON.
    pub report: String,
}

/// Changes a program. If its stack cannot be saved, it still gets check-ins, and
/// the report says why.
pub fn load(input: &[u8], opts: &Options) -> Result<Output> {
    let m = Module::parse(input)?;
    check_flag_place(&m, opts)?;
    match rewrite(input, &m, opts, None) {
        Err(Problem::Stack(reason)) => {
            let opts = Options { saves: Vec::new(), ..opts.clone() };
            rewrite(input, &m, &opts, Some(reason)).map_err(Problem::text)
        }
        result => result.map_err(Problem::text),
    }
}

enum Problem {
    /// The stack of this program cannot be saved.
    Stack(String),
    Other(String),
}

impl Problem {
    fn text(self) -> String {
        match self {
            Problem::Stack(text) | Problem::Other(text) => text,
        }
    }
}

impl From<String> for Problem {
    fn from(text: String) -> Self {
        Problem::Other(text)
    }
}

fn check_flag_place(m: &Module, opts: &Options) -> Result<()> {
    let FlagPlace::Program { address } = opts.flag else { return Ok(()) };
    let end = address as u64 + 4;
    match m.memories.first() {
        None => Err("the program has no memory for the flag".into()),
        Some(ty) if ty.memory64 || ty.initial << ty.page_size_log2.unwrap_or(16) < end => {
            Err("the program's memory does not suit the flag".into())
        }
        Some(_) if m.data_start.is_some_and(|start| start < end) => {
            Err(format!("the program's own data covers address {address}"))
        }
        Some(_) => Ok(()),
    }
}

type Finished = (Vec<u8>, Vec<BranchHint>);

/// Functions in the order of their final numbers
struct Functions {
    first: u32,
    types: Vec<u32>,
    code: Vec<Vec<u8>>,
    hints: Vec<(u32, Vec<BranchHint>)>,
}

impl Functions {
    fn next(&self) -> u32 {
        self.first + self.code.len() as u32
    }

    fn push(&mut self, ty: u32, (code, hints): Finished) -> u32 {
        let index = self.next();
        self.types.push(ty);
        self.code.push(code);
        if !hints.is_empty() {
            self.hints.push((index, hints));
        }
        index
    }
}

/// Everything that is needed while functions are written
struct Writer<'w, 'a> {
    m: &'w Module<'a>,
    opts: &'w Options,
    added: Added,
    map: Renumber,
    types: Types,
    functions: Functions,
    /// Rebuild versions: type and code
    rebuilds: Vec<(u32, Finished)>,
    places: usize,
}

impl<'a> Writer<'_, 'a> {
    fn version(&mut self, scan: &Scan<'a>, layout: &mut Layout, version: Version, id: u32) -> Result<Code> {
        Emitter::new(scan, layout, &mut self.map, &mut self.types, &self.added, self.opts, version).write(id)
    }

    /// Adds a function that can be on a saved stack. Returns its number.
    fn add_saving(&mut self, scan: &Scan<'a>, ty: u32, params: usize) -> Result<u32> {
        self.places += scan.places.len();
        let id = self.rebuilds.len() as u32;
        let mut layout = Layout::new(scan, &mut self.map, &self.added)?;
        let normal = self.version(scan, &mut layout, Version::Normal, id)?;
        let normal = normal.finish(&layout.locals[params..]);
        let rebuild = self.version(scan, &mut layout, Version::Rebuild, id)?;
        // The rebuild version has no parameters. They become ordinary variables.
        let rebuild = rebuild.finish(&layout.locals);
        let results = self.map.val_types(scan.blocks[0].results.clone()).map_err(err)?;
        let rebuild_type = self.types.function(&[], &results);
        self.rebuilds.push((rebuild_type, rebuild));
        Ok(self.functions.push(ty, normal))
    }

    /// Adds a function that is written anew, but can never be on a saved stack.
    fn add_plain(&mut self, scan: &Scan<'a>, ty: u32, params: usize) -> Result<u32> {
        let mut layout = Layout::new(scan, &mut self.map, &self.added)?;
        let code = self.version(scan, &mut layout, Version::Plain, 0)?;
        Ok(self.functions.push(ty, code.finish(&layout.locals[params..])))
    }

    /// Adds a function that only gets checks, instruction by instruction.
    fn add_checked(&mut self, plan: &Plan, index: usize, ty: u32) -> Result<()> {
        let body = &self.m.bodies[index].code;
        let old_hints = self.m.sections.branch_hints.get(&(self.m.func_imports() + index as u32));
        let start = body.range().start;
        let mut f = Code::default();
        if plan.entry[index] {
            f.check(self.opts, &self.added, |_| {});
        }
        let mut reader = body.get_operators_reader().map_err(err)?;
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset().map_err(err)?;
            if let Some(value) = old_hints.and_then(|h| h.get(&((offset - start) as u32))) {
                f.hint(true, *value);
            }
            let is_loop = matches!(op, Operator::Loop { .. });
            match (&op, self.added.grow) {
                (Operator::MemoryGrow { mem: 0 }, Some(grow)) => f.add(&I::Call(grow)),
                _ => f.add(&self.map.instruction(op).map_err(err)?),
            };
            if is_loop && plan.loops {
                f.check(self.opts, &self.added, |_| {});
            }
        }
        let mut locals = Vec::new();
        for group in body.get_locals_reader().map_err(err)? {
            let (count, ty) = group.map_err(err)?;
            locals.extend(std::iter::repeat_n(self.map.val_type(ty).map_err(err)?, count as usize));
        }
        self.functions.push(ty, f.finish(&locals));
        Ok(())
    }

    fn add_helper(&mut self, params: &[ValType], results: &[ValType], locals: &[ValType], code: &[I]) -> u32 {
        let mut f = Code::default();
        for instruction in code {
            f.add(instruction);
        }
        f.add(&I::End);
        let ty = self.types.function(params, results);
        self.functions.push(ty, f.finish(locals))
    }
}

fn rewrite(input: &[u8], m: &Module, opts: &Options, refused: Option<String>) -> std::result::Result<Output, Problem> {
    let plan = Plan::new(m, opts);
    let s = &m.sections;
    let imports = m.func_imports();
    let defined = m.bodies.len() as u32;
    let own_saver = opts.saver == Saver::Loader;
    let on_stack: Vec<bool> = (0..m.bodies.len()).map(|f| scan::has_places(m, &plan, f)).collect();
    let saves = on_stack.contains(&true);
    let saves_here = saves && own_saver;
    if saves && !m.memories.first().is_some_and(|ty| !ty.memory64) {
        return Err(Problem::Stack("it has no 32-bit memory for the saved stack".into()));
    }

    // --- Numbers of everything that we add
    let mut map = Renumber::new(m);
    let checkin = imports;
    let grow = (opts.grow && m.memories.first().is_some_and(|ty| !ty.memory64)).then_some(checkin + 1);
    let has_flags = opts.flag == FlagPlace::Flags;
    map.added_funcs = 1 + grow.is_some() as u32;
    map.added_globals = has_flags as u32 + saves_here as u32;
    map.added_tags = saves_here as u32;
    map.share = !has_flags;
    let first_function = imports + map.added_funcs;

    // Pointers to a kernel call that can save go to a wrapper, which is a function
    // of the program that can continue the call.
    let can_save = |&f: &u32| saves_here && f < imports && plan.import_saves[f as usize];
    let wrapped: Vec<u32> = m.address_taken.iter().copied().filter(can_save).collect();
    for (i, &f) in wrapped.iter().enumerate() {
        map.wrappers.insert(f, first_function + defined + i as u32);
    }
    let first_helper = first_function + defined + wrapped.len() as u32;
    let size_of_values = |ty: u32| m.type_at(ty).params().iter().map(|ty| value_size(*ty)).sum::<u32>();
    let added = Added {
        checkin,
        grow,
        flags: m.memories.len() as u32,
        flag: m.global_imports,
        top: m.global_imports + has_flags as u32,
        save_tag: m.tag_imports,
        rebuild_table: m.tables,
        save_exception: first_helper,
        load_exception: first_helper + 1,
        exception_size: 8 + m.tags.iter().map(|&ty| size_of_values(ty)).max().unwrap_or(0),
    };

    // --- Functions
    let mut w = Writer {
        m,
        opts,
        added,
        map,
        types: Types::new(m.types.len() as u32),
        functions: Functions { first: first_function, types: vec![], code: vec![], hints: vec![] },
        rebuilds: Vec::new(),
        places: 0,
    };
    for (index, body) in m.bodies.iter().enumerate() {
        let ty = m.func_types[imports as usize + index];
        let saving = on_stack[index] && own_saver;
        // V8 refuses modules with both kinds of exceptions, and we need the newer.
        let convert = saves_here && body.legacy_exceptions;
        if !saving && !convert {
            w.add_checked(&plan, index, ty)?;
            continue;
        }
        let refuse = |reason: String| Problem::Stack(format!("function {}: {reason}", imports as usize + index));
        let scan = scan::scan(m, &plan, index).map_err(refuse)?;
        let params = m.type_at(ty).params().len();
        if saving { w.add_saving(&scan, ty, params) } else { w.add_plain(&scan, ty, params) }.map_err(refuse)?;
    }
    for &f in &wrapped {
        let ty = m.func_types[f as usize];
        let (params, results) = (m.type_at(ty).params(), m.type_at(ty).results());
        let argument = |(i, &ty)| (Operator::LocalGet { local_index: i as u32 }, 0, vec![ty], None);
        let mut code: Vec<Small> = params.iter().enumerate().map(argument).collect();
        let call = Operator::Call { function_index: f };
        code.push((call, params.len(), results.to_vec(), Some(PlaceKind::Kernel)));
        let scan = scan::small(m, params, &[], results, code).map_err(Problem::Stack)?;
        w.add_saving(&scan, ty, params.len())?;
    }
    if saves_here {
        add_exception_helpers(&mut w);
    }

    // --- What the kernel uses
    let mut exports: Vec<(&str, u32)> = Vec::new();
    let mut globals = SavedGlobals::default();
    if saves {
        globals = add_global_helpers(&mut w)?;
        exports.extend([("cauldron.save_globals", globals.save), ("cauldron.restore_globals", globals.restore)]);
    }
    let is_handler = |ty: &Option<wasmparser::FuncType>| {
        ty.as_ref().is_some_and(|ty| ty.params() == [V::I32] && ty.results().is_empty())
    };
    let handler_type = m.types.iter().position(is_handler);
    let mut handler_saves = false;
    if let (Some(sp), true, Some(ty)) = (m.stack_pointer, m.function_table, handler_type) {
        handler_saves = plan.indirect_can_save(ty as u32);
        let code = run_handler_code(sp.global, ty as u32, opts.red_zone, handler_saves);
        let scan = scan::small(m, &[V::I32, V::I32], &[V::I32], &[], code)?;
        let type_index = w.types.function(&[ValType::I32, ValType::I32], &[]);
        let index = if handler_saves && saves_here {
            w.add_saving(&scan, type_index, 2)?
        } else {
            w.add_plain(&scan, type_index, 2)?
        };
        exports.push(("cauldron.run_handler", index));
    }
    if saves_here {
        let mut f = Code::default();
        f.rebuild_next(&w.added, &mut w.types, &[]);
        f.add(&I::End);
        let ty = w.types.function(&[], &[]);
        exports.push(("cauldron.continue", w.functions.push(ty, f.finish(&[]))));
    }
    // The start function would run before the kernel can use the instance's
    // exports, and again in every forked copy. The kernel calls it instead.
    if let Some(start) = m.start {
        exports.push(("cauldron.start", w.map.function(start)));
    }
    let first_rebuild = w.functions.next();
    for (ty, code) in std::mem::take(&mut w.rebuilds) {
        w.functions.push(ty, code);
    }
    let rebuilds = w.functions.next() - first_rebuild;

    // --- The module
    let Writer { mut map, added, mut types, functions, places, .. } = w;
    let nothing = types.function(&[], &[]);
    let grow_type = types.function(&[ValType::I32], &[ValType::I32]);
    let mut module = wasm_encoder::Module::new();
    let copy = |name, data| CustomSection { name: Cow::Borrowed(name), data: Cow::Borrowed(data) };
    // Dynamic linking information has to come first.
    for (name, data) in s.custom.iter().filter(|(name, _)| *name == "dylink.0") {
        module.section(&copy(name, data));
    }

    let mut section = wasm_encoder::TypeSection::new();
    if let Some(reader) = s.types.clone() {
        map.parse_type_section(&mut section, reader).map_err(err)?;
    }
    for (params, results) in &types.added {
        section.ty().function(params.iter().copied(), results.iter().copied());
    }
    module.section(&section);

    // The program's memory becomes an import, so that the kernel can create it
    // before the program starts.
    let mut section = ImportSection::new();
    if let Some(reader) = s.imports.clone() {
        for import in reader.into_imports() {
            let import = import.map_err(err)?;
            match map.entity_type(import.ty).map_err(err)? {
                EntityType::Memory(_) => {}
                ty => {
                    section.import(import.module, import.name, ty);
                }
            }
        }
    }
    section.import("cauldron", "checkin", EntityType::Function(nothing));
    if grow.is_some() {
        section.import("cauldron", "grow", EntityType::Function(grow_type));
    }
    let memory = m.memories.first().map(|ty| map.memory_type(*ty)).transpose().map_err(err)?;
    if let Some(ty) = memory {
        section.import("env", "memory", EntityType::Memory(ty));
    }
    let global = |mutable| {
        EntityType::Global(wasm_encoder::GlobalType { val_type: ValType::I32, mutable, shared: false })
    };
    if has_flags {
        // With this maximum, the browser refuses any larger memory. The kernel's
        // own memory cannot end up here by mistake.
        let one_page = wasm_encoder::MemoryType {
            minimum: 1,
            maximum: Some(1),
            memory64: false,
            shared: true,
            page_size_log2: None,
        };
        section.import("cauldron", "flags", EntityType::Memory(one_page));
        section.import("cauldron", "flag", global(false));
    }
    if saves_here {
        section.import("cauldron", "stack_top", global(true));
        let kind = wasm_encoder::TagKind::Exception;
        section.import("cauldron", "save", EntityType::Tag(wasm_encoder::TagType { kind, func_type_idx: nothing }));
    }
    module.section(&section);

    let mut section = FunctionSection::new();
    for &ty in &functions.types {
        section.function(ty);
    }
    module.section(&section);
    if s.tables.is_some() || saves_here {
        let mut section = wasm_encoder::TableSection::new();
        if let Some(reader) = s.tables.clone() {
            map.parse_table_section(&mut section, reader).map_err(err)?;
        }
        if saves_here {
            section.table(wasm_encoder::TableType {
                element_type: wasm_encoder::RefType::FUNCREF,
                table64: false,
                minimum: rebuilds as u64,
                maximum: Some(rebuilds as u64),
                shared: false,
            });
        }
        module.section(&section);
    }
    if let Some(reader) = s.tags.clone() {
        let mut section = wasm_encoder::TagSection::new();
        map.parse_tag_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }
    if let Some(reader) = s.globals.clone() {
        let mut section = wasm_encoder::GlobalSection::new();
        map.parse_global_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }

    let mut section = ExportSection::new();
    if let Some(reader) = s.exports.clone() {
        map.parse_export_section(&mut section, reader).map_err(err)?;
    }
    if saves && !own_saver {
        // Binaryen finds the memory for the saved stack by this name.
        section.export("cauldron.stack_memory", ExportKind::Memory, STACK_MEMORY);
    }
    for (name, index) in &exports {
        section.export(name, ExportKind::Func, *index);
    }
    module.section(&section);

    if s.elements.is_some() || saves_here {
        let mut section = wasm_encoder::ElementSection::new();
        if let Some(reader) = s.elements.clone() {
            map.parse_element_section(&mut section, reader).map_err(err)?;
        }
        if saves_here {
            let functions: Vec<u32> = (first_rebuild..first_rebuild + rebuilds).collect();
            section.active(
                Some(added.rebuild_table),
                &wasm_encoder::ConstExpr::i32_const(0),
                wasm_encoder::Elements::Functions(functions.into()),
            );
        }
        module.section(&section);
    }
    if let Some(count) = s.data_count {
        module.section(&wasm_encoder::DataCountSection { count });
    }
    // Branch hints refer to positions in the code and have to come before it.
    if !functions.hints.is_empty() {
        let mut section = BranchHints::new();
        for (index, hints) in &functions.hints {
            section.function_hints(*index, hints.iter().copied());
        }
        module.section(&section);
    }
    let mut section = CodeSection::new();
    for code in &functions.code {
        section.raw(code);
    }
    module.section(&section);
    if let Some(reader) = s.data.clone() {
        let mut section = wasm_encoder::DataSection::new();
        map.parse_data_section(&mut section, reader).map_err(err)?;
        module.section(&section);
    }

    match opts.names {
        Names::Strip => {}
        Names::Index => {
            let mut names = NameMap::new();
            for f in 0..functions.next() {
                names.append(f, &format!("f{f}"));
            }
            let mut section = NameSection::new();
            section.functions(&names);
            module.section(&section);
        }
        Names::Keep => {
            if let Some(reader) = s.names.clone() {
                let mut own = vec![(checkin, "cauldron.checkin")];
                own.extend(grow.map(|index| (index, "cauldron.grow")));
                own.extend(exports.iter().filter(|e| e.0 != "cauldron.start").map(|&(name, index)| (index, name)));
                module.section(&names(&mut map, reader, own)?);
            }
        }
    }
    for (name, data) in s.custom.iter().filter(|(name, _)| *name != "dylink.0") {
        module.section(&copy(name, data));
    }

    let meta = format!(
        "{{\"version\":2,\"memory\":{},\"flag\":\"{}\",\"globalsBytes\":{},\"savesStack\":{saves}}}",
        memory.map_or("null".into(), |ty| format!(
            "{{\"min\":{},\"max\":{},\"shared\":{}}}",
            ty.minimum,
            ty.maximum.map_or("null".to_string(), |max| max.to_string()),
            ty.shared
        )),
        match opts.flag {
            FlagPlace::Program { address } => format!("program:{address}"),
            FlagPlace::Flags => "flags".into(),
        },
        globals.saved.len() * 16,
    );
    module.section(&copy("cauldron", meta.as_bytes()));

    let wasm = module.finish();
    if opts.validate {
        Validator::new_with_features(WasmFeatures::all())
            .validate_all(&wasm)
            .map_err(|e| format!("the result is not valid: {e}"))?;
    }

    // Binaryen gets the numbers of all functions that need its Asyncify.
    let mut asyncify: Vec<u32> = Vec::new();
    if saves && !own_saver {
        asyncify.extend((0..defined).filter(|&f| plan.can_save[f as usize]).map(|f| f + first_function));
        asyncify.extend(exports.iter().filter(|e| handler_saves && e.0 == "cauldron.run_handler").map(|e| e.1));
    }
    let entry_checks = plan.entry.iter().filter(|&&x| x).count();
    let loops: usize = m.bodies.iter().map(|b| b.loops.len()).sum();
    let mut report = String::new();
    let _ = write!(
        report,
        "{{\"bytesIn\":{},\"bytesOut\":{},\"functions\":{defined},\"loops\":{loops},\"checks\":{{\"entry\":{entry_checks},\"loop\":{}}},\"stack\":{{\"functions\":{},\"places\":{places},\"refused\":{}}},\"stackPointer\":{},\"savedGlobals\":{:?},\"unsavedGlobals\":{:?},\"droppedSections\":{:?},\"meta\":{meta},\"asyncify\":{asyncify:?}}}",
        input.len(),
        wasm.len(),
        if plan.loops { loops } else { 0 },
        on_stack.iter().filter(|&&x| x).count(),
        refused.map_or("null".into(), |reason| format!("{reason:?}")),
        m.stack_pointer.map_or("null".into(), |sp| format!(
            "{{\"global\":{},\"named\":{}}}",
            sp.global, sp.named
        )),
        globals.saved,
        globals.unsaved,
        s.dropped,
    );
    Ok(Output { wasm, report })
}

fn value_size(ty: V) -> u32 {
    if ty == V::V128 { 16 } else { 8 }
}

/// Instructions that write a value to memory and read it back
fn access(ty: ValType, offset: u32) -> (I<'static>, I<'static>) {
    let arg = memarg(STACK_MEMORY, offset, 2);
    match ty {
        ValType::I32 => (I::I32Store(arg), I::I32Load(arg)),
        ValType::I64 => (I::I64Store(arg), I::I64Load(arg)),
        ValType::F32 => (I::F32Store(arg), I::F32Load(arg)),
        ValType::F64 => (I::F64Store(arg), I::F64Load(arg)),
        ValType::V128 => (I::V128Store(arg), I::V128Load(arg)),
        ValType::Ref(_) => unreachable!("references cannot be written to memory"),
    }
}

/// `run_handler(function, signal)` calls a signal handler. It moves the stack
/// pointer past the red zone first, and puts it back afterwards.
fn run_handler_code<'a>(stack_pointer: u32, type_index: u32, red_zone: u32, saves: bool) -> Vec<Small<'a>> {
    use Operator as O;
    let one = || vec![V::I32];
    vec![
        (O::GlobalGet { global_index: stack_pointer }, 0, one(), None),
        (O::LocalTee { local_index: 2 }, 1, one(), None),
        (O::I32Const { value: red_zone as i32 }, 0, one(), None),
        (O::I32Sub, 2, one(), None),
        (O::I32Const { value: -16 }, 0, one(), None),
        (O::I32And, 2, one(), None),
        (O::GlobalSet { global_index: stack_pointer }, 1, vec![], None),
        (O::LocalGet { local_index: 1 }, 0, one(), None),
        (O::LocalGet { local_index: 0 }, 0, one(), None),
        (O::CallIndirect { type_index, table_index: 0 }, 2, vec![], saves.then_some(PlaceKind::Call)),
        (O::LocalGet { local_index: 2 }, 0, one(), None),
        (O::GlobalSet { global_index: stack_pointer }, 1, vec![], None),
    ]
}

#[derive(Default)]
struct SavedGlobals {
    save: u32,
    restore: u32,
    saved: Vec<u32>,
    unsaved: Vec<u32>,
}

/// `save_globals(address)` copies the program's mutable globals into its memory,
/// 16 bytes for each, and `restore_globals(address)` copies them back.
fn add_global_helpers(w: &mut Writer) -> Result<SavedGlobals> {
    let mut globals = SavedGlobals::default();
    let (mut save, mut restore) = (Vec::new(), Vec::new());
    for (i, global) in w.m.globals.iter().enumerate().filter(|(_, g)| g.mutable) {
        if matches!(global.content_type, V::Ref(_)) {
            // References cannot be written to memory.
            globals.unsaved.push(i as u32);
            continue;
        }
        let g = w.map.global(i as u32);
        let ty = w.map.val_type(global.content_type).map_err(err)?;
        let (store, load) = access(ty, globals.saved.len() as u32 * 16);
        save.extend([I::LocalGet(0), I::GlobalGet(g), store]);
        restore.extend([I::LocalGet(0), load, I::GlobalSet(g)]);
        globals.saved.push(i as u32);
    }
    globals.save = w.add_helper(&[ValType::I32], &[], &[], &save);
    globals.restore = w.add_helper(&[ValType::I32], &[], &[], &restore);
    Ok(globals)
}

/// An exception that the program holds on to is saved as its tag and its values.
/// To get at them, `save_exception` throws it and catches it again.
fn add_exception_helpers(w: &mut Writer) {
    let word = |offset| memarg(STACK_MEMORY, offset, 2);
    let exnref = ValType::Ref(wasm_encoder::RefType::EXNREF);
    let block = |w: &mut Writer, results: &[ValType]| match results {
        [] => BlockType::Empty,
        [ty] => BlockType::Result(*ty),
        _ => BlockType::FunctionType(w.types.function(&[], results)),
    };
    let mut tags: Vec<(u32, Vec<V>, Vec<ValType>)> = Vec::new();
    for (i, &ty) in w.m.tags.iter().enumerate() {
        let values = w.m.type_at(ty).params().to_vec();
        // An exception that carries references cannot be saved. Leave it out.
        if !values.iter().any(|ty| matches!(ty, V::Ref(_))) {
            let encoded = values.iter().map(|&ty| w.map.val_type(ty).unwrap()).collect();
            tags.push((w.map.tag(i as u32), values, encoded));
        }
    }

    // save_exception(exception, address, offset)
    let mut locals: Vec<ValType> = Vec::new();
    let mut code = vec![I::LocalGet(1), I::LocalGet(2), I::I32Add, I::LocalTee(1), I::I32Const(0)];
    code.extend([I::I32Store(word(0)), I::LocalGet(0), I::RefIsNull, I::If(BlockType::Empty), I::Return, I::End]);
    for (_, _, values) in tags.iter().rev() {
        let ty = block(w, values);
        code.push(I::Block(ty));
    }
    let catches: Vec<Catch> =
        tags.iter().enumerate().map(|(i, &(tag, ..))| Catch::One { tag, label: i as u32 }).collect();
    code.push(I::TryTable(BlockType::Empty, catches.into()));
    code.extend([I::LocalGet(0), I::ThrowRef, I::End, I::Unreachable]);
    for (i, (_, types, values)) in tags.iter().enumerate() {
        code.push(I::End);
        let first = 3 + locals.len() as u32;
        locals.extend(values);
        code.extend((0..values.len() as u32).rev().map(|v| I::LocalSet(first + v)));
        let mut offset = 8;
        for (v, ty) in values.iter().enumerate() {
            code.extend([I::LocalGet(1), I::LocalGet(first + v as u32), access(*ty, offset).0]);
            offset += value_size(types[v]);
        }
        code.extend([I::LocalGet(1), I::I32Const(i as i32 + 1), I::I32Store(word(0)), I::Return]);
    }
    let index = w.add_helper(&[exnref, ValType::I32, ValType::I32], &[], &locals, &code);
    debug_assert_eq!(index, w.added.save_exception);

    // load_exception(address, offset) -> exception
    let mut code = vec![I::LocalGet(0), I::LocalGet(1), I::I32Add, I::LocalSet(0)];
    for (i, (tag, types, values)) in tags.iter().enumerate() {
        let caught: Vec<ValType> = values.iter().copied().chain([exnref]).collect();
        code.extend([I::LocalGet(0), I::I32Load(word(0)), I::I32Const(i as i32 + 1), I::I32Eq]);
        code.push(I::If(BlockType::Empty));
        let ty = block(w, &caught);
        code.push(I::Block(ty));
        code.push(I::TryTable(BlockType::Empty, vec![Catch::OneRef { tag: *tag, label: 0 }].into()));
        let mut offset = 8;
        for (v, ty) in values.iter().enumerate() {
            code.extend([I::LocalGet(0), access(*ty, offset).1]);
            offset += value_size(types[v]);
        }
        code.extend([I::Throw(*tag), I::End, I::Unreachable, I::End, I::Return, I::End]);
    }
    let ty = wasm_encoder::AbstractHeapType::Exn;
    code.push(I::RefNull(wasm_encoder::HeapType::Abstract { shared: false, ty }));
    let index = w.add_helper(&[ValType::I32, ValType::I32], &[exnref], &[], &code);
    debug_assert_eq!(index, w.added.load_exception);
}

/// Keeps the program's names for functions and adds ours, in index order.
fn names<'n>(
    map: &mut Renumber,
    reader: wasmparser::NameSectionReader<'n>,
    mut own: Vec<(u32, &'n str)>,
) -> Result<NameSection> {
    let mut section = NameSection::new();
    for part in reader {
        match part.map_err(err)? {
            wasmparser::Name::Function(old) => {
                for naming in old {
                    let naming = naming.map_err(err)?;
                    own.push((map.function(naming.index), naming.name));
                }
                own.sort_by_key(|(i, _)| *i);
                own.dedup_by_key(|(i, _)| *i);
                let mut out = NameMap::new();
                for (index, name) in own.drain(..) {
                    out.append(index, name);
                }
                section.functions(&out);
            }
            // Variables, labels and types may have changed.
            wasmparser::Name::Local(_) | wasmparser::Name::Label(_) => {}
            other => map.parse_custom_name_subsection(&mut section, other).map_err(err)?,
        }
    }
    Ok(section)
}
