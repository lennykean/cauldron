//! Reads a module and decides where checks are needed.

use crate::options::{EntryChecks, LoopChecks, Options};
use std::collections::{BTreeSet, HashMap, HashSet};
use wasmparser::{
    CompositeInnerType, ElementItems, ExternalKind, FuncType, FunctionBody, KnownCustom, Operator,
    Parser, Payload, TypeRef,
};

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
    pub tables: u32,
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
    pub bodies: Vec<Body>,
    pub code: Vec<FunctionBody<'a>>,
    pub sections: Sections<'a>,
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

#[derive(Default, Debug)]
pub struct Body {
    pub ops: u32,
    pub calls: Vec<u32>,
    /// Type indices of indirect calls.
    pub indirect: Vec<u32>,
    pub loops: Vec<Loop>,
}

#[derive(Default, Debug, Clone, Copy)]
pub struct Loop {
    pub ops: u32,
    pub calls: bool,
    pub inner: bool,
}

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl<'a> Module<'a> {
    pub fn parse(input: &'a [u8]) -> Result<Self> {
        let mut m = Module { exact_types: true, ..Default::default() };
        let mut names: HashMap<u32, String> = HashMap::new();
        for payload in Parser::new(0).parse_all(input) {
            match payload.map_err(err)? {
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
                        match import.ty {
                            TypeRef::Func(ty) | TypeRef::FuncExact(ty) => {
                                m.func_types.push(ty);
                                m.func_import_names
                                    .push(format!("{}.{}", import.module, import.name));
                            }
                            TypeRef::Memory(ty) => {
                                m.memories.push(ty);
                                m.memory_imports += 1;
                            }
                            TypeRef::Global(ty) => {
                                if import.name == "__stack_pointer" {
                                    names.insert(m.global_imports, import.name.into());
                                }
                                m.globals.push(ty);
                                m.global_imports += 1;
                            }
                            TypeRef::Table(_) => {
                                m.tables += 1;
                                m.open_table = true;
                            }
                            TypeRef::Tag(_) => {}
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
                    m.tables += s.count();
                    m.sections.tables = Some(s);
                }
                Payload::MemorySection(s) => {
                    for ty in s {
                        m.memories.push(ty.map_err(err)?);
                    }
                }
                Payload::TagSection(s) => m.sections.tags = Some(s),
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
                        if export.kind == ExternalKind::Global && export.name == "__stack_pointer" {
                            names.insert(export.index, export.name.into());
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
                Payload::CodeSectionEntry(body) => {
                    let info = m.scan_body(&body)?;
                    m.bodies.push(info);
                    m.code.push(body);
                }
                Payload::CustomSection(s) => match s.as_known() {
                    KnownCustom::Name(reader) => {
                        for part in reader.clone() {
                            if let Ok(wasmparser::Name::Global(map)) = part {
                                for naming in map {
                                    let naming = naming.map_err(err)?;
                                    if naming.name == "__stack_pointer" {
                                        names.insert(naming.index, naming.name.into());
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
        m.stack_pointer = names
            .keys()
            .min()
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

    fn scan_const(&mut self, expr: wasmparser::ConstExpr<'_>) -> Result<()> {
        let mut ops = expr.get_operators_reader();
        while !ops.eof() {
            if let Operator::RefFunc { function_index } = ops.read().map_err(err)? {
                self.address_taken.insert(function_index);
            }
        }
        Ok(())
    }

    fn scan_body(&mut self, body: &FunctionBody<'_>) -> Result<Body> {
        let mut info = Body::default();
        // For every open block: the loop it opened, if it is one.
        let mut open: Vec<Option<usize>> = vec![None];
        let mut enclosing: Vec<usize> = Vec::new();
        let mut reader = body.get_operators_reader().map_err(err)?;
        while !reader.eof() {
            let op = reader.read().map_err(err)?;
            info.ops += 1;
            for &l in &enclosing {
                info.loops[l].ops += 1;
            }
            let mut call = false;
            match op {
                Operator::Loop { .. } => {
                    for &l in &enclosing {
                        info.loops[l].inner = true;
                    }
                    enclosing.push(info.loops.len());
                    open.push(Some(info.loops.len()));
                    info.loops.push(Loop::default());
                }
                Operator::Block { .. }
                | Operator::If { .. }
                | Operator::Try { .. }
                | Operator::TryTable { .. } => open.push(None),
                Operator::End | Operator::Delegate { .. } => {
                    if let Some(Some(_)) = open.pop() {
                        enclosing.pop();
                    }
                }
                Operator::Call { function_index } | Operator::ReturnCall { function_index } => {
                    info.calls.push(function_index);
                    call = true;
                }
                Operator::CallIndirect { type_index, .. }
                | Operator::ReturnCallIndirect { type_index, .. }
                | Operator::CallRef { type_index }
                | Operator::ReturnCallRef { type_index } => {
                    info.indirect.push(type_index);
                    call = true;
                }
                Operator::RefFunc { function_index } => {
                    self.address_taken.insert(function_index);
                }
                _ => {}
            }
            if call {
                for &l in &enclosing {
                    info.loops[l].calls = true;
                }
            }
        }
        info.calls.sort_unstable();
        info.calls.dedup();
        info.indirect.sort_unstable();
        info.indirect.dedup();
        Ok(info)
    }
}

/// Where the checks go. Function numbers count from the first function that the
/// module defines, so imports are not included.
#[derive(Default)]
pub struct Plan {
    pub entry: HashSet<u32>,
    /// Indirect calls to check: calling function and signature.
    pub indirect: HashSet<(u32, u32)>,
    pub loops: bool,
    /// Functions that can be on the stack when it is saved.
    pub on_saved_stack: BTreeSet<u32>,
}

/// The call graph. Nodes are the defined functions, followed by one node per
/// signature that stands for "any function of this type whose address is taken".
struct Graph {
    functions: usize,
    edges: Vec<Vec<u32>>,
}

pub struct Signatures {
    /// Signature number of every type index.
    of_type: Vec<u32>,
    count: usize,
}

impl Signatures {
    pub fn new(m: &Module) -> Self {
        let mut seen: HashMap<&FuncType, u32> = HashMap::new();
        let mut of_type = Vec::with_capacity(m.types.len());
        for ty in &m.types {
            let next = seen.len() as u32;
            of_type.push(match ty {
                _ if !m.exact_types => 0,
                Some(f) => *seen.entry(f).or_insert(next),
                None => u32::MAX,
            });
        }
        let count = seen.len().max(1);
        Signatures { of_type, count }
    }
    pub fn of(&self, type_index: u32) -> u32 {
        self.of_type[type_index as usize]
    }
}

impl Graph {
    fn new(m: &Module, signatures: &Signatures) -> Self {
        let functions = m.bodies.len();
        let imports = m.func_imports();
        let mut edges = vec![Vec::new(); functions + signatures.count];
        for (f, body) in m.bodies.iter().enumerate() {
            for &callee in &body.calls {
                if callee >= imports {
                    edges[f].push(callee - imports);
                }
            }
            for &ty in &body.indirect {
                edges[f].push(functions as u32 + signatures.of(ty));
            }
        }
        for &f in &m.address_taken {
            if f >= imports {
                let signature = signatures.of(m.func_types[f as usize]);
                edges[functions + signature as usize].push(f - imports);
            }
        }
        Graph { functions, edges }
    }

    /// Tarjan's algorithm without recursion. Only returns components that contain a cycle.
    fn cycles(&self, alive: &[bool]) -> Vec<Vec<u32>> {
        const NEW: u32 = u32::MAX;
        let n = self.edges.len();
        let (mut index, mut low) = (vec![NEW; n], vec![0u32; n]);
        let mut on_stack = vec![false; n];
        let mut stack: Vec<u32> = Vec::new();
        let mut work: Vec<(u32, usize)> = Vec::new();
        let mut next = 0;
        let mut found = Vec::new();
        for root in 0..n as u32 {
            if !alive[root as usize] || index[root as usize] != NEW {
                continue;
            }
            work.push((root, 0));
            while let Some((node, edge)) = work.pop() {
                let v = node as usize;
                if edge == 0 {
                    index[v] = next;
                    low[v] = next;
                    next += 1;
                    stack.push(node);
                    on_stack[v] = true;
                }
                let mut position = edge;
                let mut child = None;
                while let Some(&w) = self.edges[v].get(position) {
                    position += 1;
                    if !alive[w as usize] {
                        continue;
                    }
                    if index[w as usize] == NEW {
                        child = Some(w);
                        break;
                    }
                    if on_stack[w as usize] {
                        low[v] = low[v].min(index[w as usize]);
                    }
                }
                if let Some(w) = child {
                    // `position` is at least 1 here, so `node` is not set up again.
                    work.push((node, position));
                    work.push((w, 0));
                    continue;
                }
                if let Some(&(parent, _)) = work.last() {
                    low[parent as usize] = low[parent as usize].min(low[v]);
                }
                if low[v] == index[v] {
                    let start = stack.iter().rposition(|&s| s == node).unwrap();
                    let members = stack.split_off(start);
                    for &s in &members {
                        on_stack[s as usize] = false;
                    }
                    if members.len() > 1 || self.edges[v].contains(&node) {
                        found.push(members);
                    }
                }
            }
        }
        found
    }

    /// Picks functions so that every cycle in the graph contains at least one of
    /// them. Finding the smallest such set is hard, so this is a heuristic.
    fn cut(&self, m: &Module, mut alive: Vec<bool>) -> HashSet<u32> {
        let mut chosen = HashSet::new();
        loop {
            let cycles = self.cycles(&alive);
            if cycles.is_empty() {
                return chosen;
            }
            for members in cycles {
                let inside: HashSet<u32> = members.iter().copied().collect();
                // A function that calls itself has to be in the set anyway.
                let selfish: Vec<u32> = members
                    .iter()
                    .copied()
                    .filter(|&f| self.edges[f as usize].contains(&f))
                    .collect();
                let picks = if selfish.is_empty() {
                    let mut incoming: HashMap<u32, u64> = HashMap::new();
                    for &f in &members {
                        for g in self.edges[f as usize].iter().filter(|g| inside.contains(g)) {
                            *incoming.entry(*g).or_default() += 1;
                        }
                    }
                    let score = |f: u32| {
                        let out = self.edges[f as usize]
                            .iter()
                            .filter(|g| inside.contains(g))
                            .count() as u64;
                        let degree = incoming.get(&f).copied().unwrap_or(0) * out;
                        // Among equals, take the larger function: one check matters less there.
                        (degree, m.bodies[f as usize].ops, std::cmp::Reverse(f))
                    };
                    vec![members.iter().copied().max_by_key(|&f| score(f)).unwrap()]
                } else {
                    selfish
                };
                for f in picks {
                    alive[f as usize] = false;
                    chosen.insert(f);
                }
            }
        }
    }
}

impl Plan {
    pub fn new(m: &Module, opts: &Options) -> Self {
        let signatures = Signatures::new(m);
        let graph = Graph::new(m, &signatures);
        let mut plan = Plan { loops: opts.loops == LoopChecks::All, ..Default::default() };
        let all = 0..m.bodies.len() as u32;
        let entry = match opts.entry {
            EntryChecks::Cycles if m.library => EntryChecks::NonLeaf,
            entry => entry,
        };
        match entry {
            EntryChecks::None => {}
            EntryChecks::All => plan.entry = all.collect(),
            EntryChecks::NonLeaf => {
                plan.entry = all
                    .filter(|&f| {
                        let body = &m.bodies[f as usize];
                        !body.calls.is_empty() || !body.indirect.is_empty()
                    })
                    .collect()
            }
            EntryChecks::Cycles => {
                // Functions that call each other directly
                let mut alive = vec![true; graph.edges.len()];
                alive[graph.functions..].fill(false);
                plan.entry = graph.cut(m, alive);
                // What can still recurse then goes through an indirect call.
                let mut alive = vec![true; graph.edges.len()];
                for &f in &plan.entry {
                    alive[f as usize] = false;
                }
                for members in graph.cycles(&alive) {
                    let inside: HashSet<u32> = members.iter().copied().collect();
                    for &f in members.iter().filter(|&&f| (f as usize) < graph.functions) {
                        for &ty in &m.bodies[f as usize].indirect {
                            let signature = signatures.of(ty);
                            if inside.contains(&(graph.functions as u32 + signature)) {
                                plan.indirect.insert((f, signature));
                            }
                        }
                    }
                }
            }
        }
        if !opts.reach.is_empty() {
            plan.on_saved_stack = reach(m, opts, &plan, &graph, &signatures);
        }
        plan
    }
}

/// Finds every function that can be on the stack while one of the listed imports runs.
fn reach(
    m: &Module,
    opts: &Options,
    plan: &Plan,
    graph: &Graph,
    signatures: &Signatures,
) -> BTreeSet<u32> {
    let listed = |name: &str| {
        opts.reach.iter().any(|pattern| match pattern.strip_suffix('*') {
            Some(prefix) => name.starts_with(prefix),
            None => name == pattern,
        })
    };
    let imports = m.func_imports();
    let saves: Vec<bool> = m.func_import_names.iter().map(|n| listed(n)).collect();
    let at_checks = listed("cauldron.checkin");

    let mut callers = vec![Vec::new(); graph.edges.len()];
    for (from, edges) in graph.edges.iter().enumerate() {
        for &to in edges {
            callers[to as usize].push(from as u32);
        }
    }
    let mut work: Vec<u32> = Vec::new();
    for (f, body) in m.bodies.iter().enumerate() {
        let direct = body.calls.iter().any(|&c| c < imports && saves[c as usize]);
        let checks = at_checks
            && (plan.entry.contains(&(f as u32))
                || (plan.loops && !body.loops.is_empty())
                || plan.indirect.iter().any(|&(caller, _)| caller == f as u32));
        if direct || checks {
            work.push(f as u32);
        }
    }
    if m.open_table {
        work.extend(graph.functions as u32..graph.edges.len() as u32);
    }
    for &f in &m.address_taken {
        if f < imports && saves[f as usize] {
            work.push(graph.functions as u32 + signatures.of(m.func_types[f as usize]));
        }
    }
    let mut seen: BTreeSet<u32> = BTreeSet::new();
    while let Some(node) = work.pop() {
        if seen.insert(node) {
            work.extend(&callers[node as usize]);
        }
    }
    seen.retain(|&node| (node as usize) < graph.functions);
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(wat: &str, options: &str) -> Plan {
        let wasm = wat::parse_str(wat).unwrap();
        let m = Module::parse(&wasm).unwrap();
        Plan::new(&m, &Options::parse(options).unwrap())
    }

    fn sorted(set: &HashSet<u32>) -> Vec<u32> {
        let mut v: Vec<u32> = set.iter().copied().collect();
        v.sort_unstable();
        v
    }

    #[test]
    fn straight_calls_need_no_check() {
        let p = plan(
            "(module (func $a call $b call $b) (func $b call $c) (func $c))",
            "entry=cycles",
        );
        assert!(p.entry.is_empty() && p.indirect.is_empty());
    }

    #[test]
    fn self_recursion_is_checked() {
        let p = plan("(module (func $a call $b) (func $b call $b))", "entry=cycles");
        assert_eq!(sorted(&p.entry), [1]);
    }

    #[test]
    fn one_check_breaks_a_ring() {
        let p = plan(
            "(module (func $a call $b) (func $b call $c) (func $c call $a) (func $d call $a))",
            "entry=cycles",
        );
        assert_eq!(p.entry.len(), 1);
        assert!(!p.entry.contains(&3));
    }

    #[test]
    fn hub_is_chosen_before_spokes() {
        // $hub calls three functions that all call it back.
        let p = plan(
            "(module (func $x call $hub) (func $y call $hub) (func $z call $hub)
               (func $hub call $x call $y call $z))",
            "entry=cycles",
        );
        assert_eq!(sorted(&p.entry), [3]);
    }

    #[test]
    fn indirect_recursion_is_checked_at_the_call() {
        let wat = "(module (type $t (func)) (type $u (func (param i32)))
             (table 2 funcref) (elem (i32.const 0) $a $b)
             (func $a (type $t) (call_indirect (type $t) (i32.const 0)))
             (func $b (type $u))
             (func $c (call_indirect (type $u) (i32.const 1) (i32.const 1))))";
        let p = plan(wat, "entry=cycles");
        assert!(p.entry.is_empty());
        assert_eq!(p.indirect.len(), 1, "only the call that can recurse");
        assert!(p.indirect.contains(&(0, 0)));
    }

    #[test]
    fn deep_graphs_do_not_overflow_the_stack() {
        let mut wat = String::from("(module ");
        for i in 0..20_000 {
            wat += &format!("(func $f{i} call $f{})", (i + 1) % 20_000);
        }
        wat += ")";
        assert_eq!(plan(&wat, "entry=cycles").entry.len(), 1);
    }

    #[test]
    fn saved_stack_follows_signatures() {
        let wat = r#"(module (type $t (func)) (type $u (func (param i32)))
             (import "wosix_1" "fork" (func $fork (result i32)))
             (table 2 funcref) (elem (i32.const 0) $forks $other)
             (func $forks (type $t) (drop (call $fork)))
             (func $other (type $u))
             (func $can (call_indirect (type $t) (i32.const 0)))
             (func $cannot (call_indirect (type $u) (i32.const 1) (i32.const 1)))
             (func $main call $can call $cannot))"#;
        let p = plan(wat, "entry=none,loops=none,reach=wosix_1.fork");
        assert_eq!(p.on_saved_stack.iter().copied().collect::<Vec<_>>(), [0, 2, 4]);
    }

    #[test]
    fn unseen_code_is_expected_to_do_anything() {
        let program = |extra: &str| {
            format!(
                r#"(module (import "wosix_1" "fork" (func $fork (result i32)))
                     (func $indirect (call_indirect (i32.const 0))) (func $leaf)
                     (func $caller call $leaf) {extra})"#
            )
        };
        let options = "entry=cycles,reach=wosix_1.fork";
        let closed = plan(&program("(table 1 funcref)"), options);
        assert!(closed.on_saved_stack.is_empty() && closed.entry.is_empty());
        let open = plan(&program(r#"(table (export "t") 1 funcref)"#), options);
        assert_eq!(open.on_saved_stack.iter().copied().collect::<Vec<_>>(), [0]);
        let library = program(r#"(@dylink.0 (mem-info)) (table 1 funcref)"#);
        assert_eq!(sorted(&plan(&library, options).entry), [0, 2]);
    }

    #[test]
    fn loops_are_measured() {
        let wasm = wat::parse_str(
            "(module (func $f (loop (loop (nop)) (call $f)) (block (loop (nop) (nop)))))",
        )
        .unwrap();
        let m = Module::parse(&wasm).unwrap();
        let loops = &m.bodies[0].loops;
        assert_eq!(loops.len(), 3);
        assert!(loops[0].calls && loops[0].inner);
        assert!(!loops[1].calls && !loops[1].inner);
        assert!(!loops[2].calls && !loops[2].inner && loops[2].ops == 3);
    }
}
