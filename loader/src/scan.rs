//! Takes one function apart: its blocks, the places where its stack can be
//! saved, and the variables that are still needed at each of those places.
//!
//! Code that can never run is left out. The older kind of exceptions (`try`)
//! becomes the newer kind (`try_table`), because we need the newer one and V8
//! refuses modules that use both.

use crate::module::{Module, Result, err};
use crate::plan::Plan;
use std::ops::Range;
use wasmparser::{BlockType, Operator, OperatorsReader, RefType, ValType};

pub type BlockId = usize;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Function,
    Block,
    Loop,
    If,
    TryTable,
}

#[derive(Debug)]
pub struct Block {
    pub kind: Kind,
    pub parent: BlockId,
    /// Number of operands below the block's parameters.
    pub base: usize,
    pub params: Vec<ValType>,
    pub results: Vec<ValType>,
    /// From the item that opens the block to the one that ends it.
    pub items: Range<usize>,
    pub has_else: bool,
    pub catches: Vec<Catch>,
}

impl Block {
    /// Types of the values that a branch to this block carries.
    pub fn label(&self) -> &[ValType] {
        if self.kind == Kind::Loop { &self.params } else { &self.results }
    }
}

#[derive(Debug)]
pub struct Catch {
    /// `None` catches everything.
    pub tag: Option<u32>,
    pub with_exception: bool,
    pub to: BlockId,
    /// Types of the values that it hands to the block.
    pub values: Vec<ValType>,
}

#[derive(Debug)]
pub enum Step<'a> {
    Op(Operator<'a>),
    /// A check-in
    Check,
    Open(BlockId),
    /// `reached` says whether the code before it runs into it.
    Else { block: BlockId, reached: bool },
    End { block: BlockId, reached: bool },
    Branch(BlockId),
    BranchIf(BlockId),
    /// The last target is the default.
    BranchTable(Vec<BlockId>),
}

#[derive(Debug)]
pub struct Item<'a> {
    pub step: Step<'a>,
    /// The innermost block around it. For the start and the end of a block, that
    /// is the block's parent.
    pub block: BlockId,
    pub pops: usize,
    /// The values that it leaves on the stack, as numbers in `Scan::values`.
    pub pushes: Range<usize>,
    pub place: Option<usize>,
    /// The program's own branch hint
    pub hint: Option<u32>,
}

#[derive(Debug)]
pub struct Value {
    pub ty: ValType,
    /// It is on the stack at some place where the stack can be saved.
    pub keep: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlaceKind {
    /// A call to another function. To continue, that function is rebuilt first.
    Call,
    /// A call to the kernel. To continue, it is called again.
    Kernel,
    /// A check-in. To continue, the kernel is called whatever the flag says.
    Check,
}

/// A place where the stack can be saved.
#[derive(Debug)]
pub struct Place {
    pub kind: PlaceKind,
    /// Types of the operands to save, from the bottom of the stack.
    pub operands: Vec<ValType>,
    /// Local variables that are needed afterwards
    pub live: Set,
}

pub struct Scan<'a> {
    pub blocks: Vec<Block>,
    pub items: Vec<Item<'a>>,
    pub values: Vec<Value>,
    pub places: Vec<Place>,
    /// Parameters, then the other local variables
    pub locals: Vec<ValType>,
    /// Local variables that are needed at the start of each loop, by block
    pub live_at_loop: Vec<Option<Set>>,
}

/// Whether a value of this type cannot be written to memory. Exceptions can,
/// with some help.
fn cannot_save(ty: ValType) -> bool {
    matches!(ty, ValType::Ref(ty) if ty != RefType::EXNREF)
}

/// What a call can lead to
fn place_of_call(m: &Module, plan: &Plan, op: &Operator) -> Option<PlaceKind> {
    let saves = match op {
        Operator::Call { function_index } | Operator::ReturnCall { function_index } => {
            let imports = m.func_imports();
            if *function_index < imports {
                return plan.import_saves[*function_index as usize].then_some(PlaceKind::Kernel);
            }
            plan.can_save[(function_index - imports) as usize]
        }
        Operator::CallIndirect { type_index, .. } | Operator::CallRef { type_index } => {
            plan.indirect_can_save(*type_index)
        }
        _ => false,
    };
    saves.then_some(PlaceKind::Call)
}

/// Whether this function can be on the stack while the stack is saved.
pub fn has_places(m: &Module, plan: &Plan, index: usize) -> bool {
    let body = &m.bodies[index];
    let imports = m.func_imports();
    let saving_import = |&f: &u32| f < imports && plan.import_saves[f as usize];
    (plan.checks_save && plan.has_check(m, index))
        || body.calls.iter().any(|&f| saving_import(&f) || (f >= imports && plan.can_save[(f - imports) as usize]))
        || body.tail_calls.iter().any(saving_import)
        || body.indirect.iter().any(|&ty| plan.indirect_can_save(ty))
}

struct Open {
    /// Where a branch to this construct goes
    label: BlockId,
    /// The values that were on the stack when it was opened
    params: Vec<usize>,
    legacy: Option<Legacy>,
}

/// An open `try` of the older kind. It becomes
///
/// ```text
/// block $done
///   block $clause2 (result ...)
///     block $clause1 (result ...)
///       try_table (catch $tag1 $clause1) (catch $tag2 $clause2)
///         ...
///       end
///       br $done
///     end
///     ... the code of clause 1
///     br $done
///   end
///   ... the code of clause 2
/// end
/// ```
struct Legacy {
    clauses: Vec<Clause>,
    next: usize,
    /// The `try_table`, while we are in it
    body: Option<BlockId>,
    /// `delegate` inside the body throws the exception again at this block's end.
    landing: Option<BlockId>,
}

struct Clause {
    tag: Option<u32>,
    block: BlockId,
    /// Variable that keeps the exception for `rethrow`
    exception: Option<u32>,
}

/// What the older `try` instructions look like, found before the real scan.
#[derive(Default)]
struct Outline {
    /// Tag of every clause, and whether `rethrow` refers to it
    clauses: Vec<(Option<u32>, bool)>,
    /// `Some(None)` passes exceptions on to the caller of the function.
    delegates_to: Option<Option<usize>>,
    receives: bool,
}

fn outline(body: &wasmparser::FunctionBody<'_>) -> Result<(Vec<Outline>, bool)> {
    let mut tries: Vec<Outline> = Vec::new();
    let mut function_receives = false;
    // For every open block: the `try` it is, and whether we are in one of its clauses.
    let mut open: Vec<Option<(usize, bool)>> = vec![None];
    let mut ops = body.get_operators_reader().map_err(err)?;
    while !ops.eof() {
        match ops.read().map_err(err)? {
            Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } | Operator::TryTable { .. } => {
                open.push(None)
            }
            Operator::Try { .. } => {
                open.push(Some((tries.len(), false)));
                tries.push(Outline::default());
            }
            op @ (Operator::Catch { .. } | Operator::CatchAll) => {
                let tag = if let Operator::Catch { tag_index } = op { Some(tag_index) } else { None };
                if let Some(Some((t, in_clause))) = open.last_mut() {
                    *in_clause = true;
                    tries[*t].clauses.push((tag, false));
                }
            }
            Operator::Rethrow { relative_depth } => {
                if let Some((t, _)) = open[open.len() - 1 - relative_depth as usize] {
                    tries[t].clauses.last_mut().ok_or("rethrow outside of a clause")?.1 = true;
                }
            }
            Operator::Delegate { relative_depth } => {
                let Some(Some((t, _))) = open.pop() else { return Err("delegate without try".into()) };
                // The exception appears at the label. The next `try` around that
                // point whose body we are in handles it.
                let from = open.len() - relative_depth as usize;
                let target = open[..from].iter().rev().find_map(|o| o.filter(|(_, in_clause)| !in_clause));
                match target {
                    Some((target, _)) => tries[target].receives = true,
                    None => function_receives = true,
                }
                tries[t].delegates_to = Some(target.map(|(target, _)| target));
            }
            Operator::End => {
                open.pop();
            }
            _ => {}
        }
    }
    Ok((tries, function_receives))
}

struct Scanner<'m, 'a> {
    m: &'m Module<'a>,
    scan: Scan<'a>,
    /// The operand stack, as numbers in `Scan::values`
    stack: Vec<usize>,
    open: Vec<Open>,
    /// The innermost open block
    block: BlockId,
    /// Set in code that can never run: how many blocks were opened inside it
    dead: Option<usize>,
}

impl<'a> Scanner<'_, 'a> {
    fn push_item(&mut self, step: Step<'a>, pops: usize, pushes: &[ValType]) -> usize {
        self.stack.truncate(self.stack.len() - pops);
        let first = self.scan.values.len();
        for &ty in pushes {
            self.stack.push(self.scan.values.len());
            self.scan.values.push(Value { ty, keep: false });
        }
        self.scan.items.push(Item {
            step,
            block: self.block,
            pops,
            pushes: first..self.scan.values.len(),
            place: None,
            hint: None,
        });
        self.scan.items.len() - 1
    }

    /// Notes that the stack can be saved here, with the lowest `operands` values on it.
    fn place(&mut self, kind: PlaceKind, operands: usize) -> Result<usize> {
        let mut types = Vec::with_capacity(operands);
        for &value in &self.stack[..operands] {
            let value = &mut self.scan.values[value];
            if cannot_save(value.ty) {
                return Err("it keeps a reference on the stack during a call".into());
            }
            value.keep = true;
            types.push(value.ty);
        }
        self.scan.places.push(Place { kind, operands: types, live: Set::default() });
        Ok(self.scan.places.len() - 1)
    }

    fn check(&mut self, saves: bool) -> Result<()> {
        let place = if saves { Some(self.place(PlaceKind::Check, self.stack.len())?) } else { None };
        let item = self.push_item(Step::Check, 0, &[]);
        self.scan.items[item].place = place;
        Ok(())
    }

    fn open_block(&mut self, kind: Kind, params: &[ValType], results: &[ValType], catches: Vec<Catch>) -> BlockId {
        let id = self.scan.blocks.len();
        self.scan.blocks.push(Block {
            kind,
            parent: self.block,
            base: self.stack.len() - params.len(),
            params: params.to_vec(),
            results: results.to_vec(),
            items: 0..0,
            has_else: false,
            catches,
        });
        // The parameters of a loop also arrive from branches to its start, so
        // they are new values.
        let item = match kind {
            Kind::Loop => self.push_item(Step::Open(id), params.len(), params),
            _ => self.push_item(Step::Open(id), 0, &[]),
        };
        self.scan.blocks[id].items.start = item;
        self.block = id;
        id
    }

    fn end_block(&mut self, id: BlockId, reached: bool) {
        debug_assert_eq!(self.block, id);
        let Block { base, parent, ref results, .. } = self.scan.blocks[id];
        let results = results.clone();
        self.block = parent;
        // Code that never gets here may have left anything on the stack.
        self.stack.truncate(base);
        let item = self.push_item(Step::End { block: id, reached }, 0, &results);
        self.scan.blocks[id].items.end = item;
    }

    fn branch(&mut self, to: BlockId) {
        let pops = self.scan.blocks[to].label().len();
        self.push_item(Step::Branch(to), pops, &[]);
    }

    fn types(&self, ty: BlockType) -> (Vec<ValType>, Vec<ValType>) {
        match ty {
            BlockType::Empty => (vec![], vec![]),
            BlockType::Type(ty) => (vec![], vec![ty]),
            BlockType::FuncType(index) => {
                let ty = self.m.type_at(index);
                (ty.params().to_vec(), ty.results().to_vec())
            }
        }
    }

    /// Types of the values that a clause for this tag receives
    fn caught(&self, tag: Option<u32>, with_exception: bool) -> Vec<ValType> {
        let mut values =
            tag.map_or(vec![], |tag| self.m.type_at(self.m.tags[tag as usize]).params().to_vec());
        if with_exception {
            values.push(ValType::EXNREF);
        }
        values
    }

    fn open_legacy(&mut self, ty: BlockType, outline: &Outline, landings: &[Option<BlockId>], function_landing: Option<BlockId>) -> Open {
        let (params, results) = self.types(ty);
        let values = self.stack[self.stack.len() - params.len()..].to_vec();
        let done = self.open_block(Kind::Block, &params, &results, vec![]);
        let mut clauses = Vec::new();
        for &(tag, rethrown) in outline.clauses.iter().rev() {
            let exception = rethrown.then(|| {
                self.scan.locals.push(ValType::EXNREF);
                self.scan.locals.len() as u32 - 1
            });
            let caught = self.caught(tag, rethrown);
            let block = self.open_block(Kind::Block, &params, &caught, vec![]);
            clauses.push(Clause { tag, block, exception });
        }
        clauses.reverse();
        let mut catches: Vec<Catch> = clauses
            .iter()
            .map(|c| Catch {
                tag: c.tag,
                with_exception: c.exception.is_some(),
                to: c.block,
                values: self.caught(c.tag, c.exception.is_some()),
            })
            .collect();
        if let Some(target) = outline.delegates_to {
            let to = target.map_or(function_landing, |t| landings[t]).expect("the outline has found it");
            catches.push(Catch { tag: None, with_exception: true, to, values: vec![ValType::EXNREF] });
        }
        let body = (!catches.is_empty()).then(|| self.open_block(Kind::TryTable, &params, &results, catches));
        let landing = outline.receives.then(|| self.open_block(Kind::Block, &params, &[ValType::EXNREF], vec![]));
        Open { label: done, params: values, legacy: Some(Legacy { clauses, next: 0, body, landing }) }
    }

    /// Ends the body of an older `try`. Its results are on the stack afterwards.
    fn end_legacy_body(&mut self, open: &mut Open, reached: bool) -> bool {
        let done = open.label;
        let legacy = open.legacy.as_mut().unwrap();
        let mut reached = reached;
        let around = legacy.body.unwrap_or(done);
        if let Some(landing) = legacy.landing.take() {
            if reached {
                self.branch(around);
            }
            self.end_block(landing, false);
            self.push_item(Step::Op(Operator::ThrowRef), 1, &[]);
            reached = false;
        }
        if let Some(body) = legacy.body.take() {
            self.end_block(body, reached);
            reached = true;
        }
        reached
    }

    /// Starts the next clause of an older `try`.
    fn next_clause(&mut self, reached: bool) {
        let mut open = self.open.pop().unwrap();
        let first = open.legacy.as_ref().unwrap().next == 0;
        let reached = if first { self.end_legacy_body(&mut open, reached) } else { reached };
        if reached {
            self.branch(open.label);
        }
        let legacy = open.legacy.as_mut().unwrap();
        let clause = &legacy.clauses[legacy.next];
        legacy.next += 1;
        self.end_block(clause.block, false);
        if let Some(local_index) = clause.exception {
            self.push_item(Step::Op(Operator::LocalSet { local_index }), 1, &[]);
        }
        self.open.push(open);
    }
}

pub fn scan<'a>(m: &Module<'a>, plan: &Plan, index: usize) -> Result<Scan<'a>> {
    let body = &m.bodies[index];
    let function = m.func_imports() + index as u32;
    let ty = m.func_type(function);
    let hints = m.sections.branch_hints.get(&function);
    let start = body.code.range().start;

    let mut locals = ty.params().to_vec();
    let mut validator = m.validator(index);
    let mut reader = body.code.get_binary_reader();
    validator.read_locals(&mut reader).map_err(err)?;
    locals.extend((locals.len() as u32..validator.len_locals()).map(|i| validator.get_local_type(i).unwrap()));

    let (tries, function_receives) = if body.legacy_exceptions { outline(&body.code)? } else { (vec![], false) };
    let mut landings: Vec<Option<BlockId>> = vec![None; tries.len()];
    let mut next_try = 0;

    let mut s = Scanner {
        m,
        scan: Scan { blocks: vec![], items: vec![], values: vec![], places: vec![], locals, live_at_loop: vec![] },
        stack: vec![],
        open: vec![],
        block: 0,
        dead: None,
    };
    s.open_block(Kind::Function, &[], ty.results(), vec![]);
    s.open.push(Open { label: 0, params: vec![], legacy: None });
    if plan.entry[index] {
        s.check(plan.checks_save)?;
    }
    let function_landing = function_receives.then(|| s.open_block(Kind::Block, &[], &[ValType::EXNREF], vec![]));

    let mut ops = OperatorsReader::new(reader);
    while !ops.eof() {
        let (op, offset) = ops.read_with_offset().map_err(err)?;
        let arity = if s.dead.is_none() { op.operator_arity(&validator) } else { None };
        validator.op(offset, &op).map_err(err)?;
        let hint = hints.and_then(|h| h.get(&((offset - start) as u32))).copied();

        // Code that can never run
        if let Some(depth) = s.dead {
            match op {
                Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } | Operator::TryTable { .. } => {
                    s.dead = Some(depth + 1);
                    continue;
                }
                Operator::Try { .. } => {
                    next_try += 1;
                    s.dead = Some(depth + 1);
                    continue;
                }
                Operator::End | Operator::Delegate { .. } if depth > 0 => {
                    s.dead = Some(depth - 1);
                    continue;
                }
                Operator::End | Operator::Delegate { .. } => {}
                Operator::Else | Operator::Catch { .. } | Operator::CatchAll if depth == 0 => {}
                _ => continue,
            }
        }
        let reached = s.dead.take().is_none();
        let label = |s: &Scanner, depth: u32| s.open[s.open.len() - 1 - depth as usize].label;
        let mut ends_here = false;

        match op {
            Operator::Block { blockty } | Operator::Loop { blockty } | Operator::If { blockty } => {
                let (params, results) = s.types(blockty);
                let kind = match op {
                    Operator::Block { .. } => Kind::Block,
                    Operator::Loop { .. } => Kind::Loop,
                    _ => Kind::If,
                };
                if kind == Kind::If {
                    s.stack.pop();
                }
                let values = s.stack[s.stack.len() - params.len()..].to_vec();
                let label = s.open_block(kind, &params, &results, vec![]);
                let opened = s.scan.blocks[label].items.start;
                s.scan.items[opened].hint = hint;
                s.open.push(Open { label, params: values, legacy: None });
                if kind == Kind::Loop && plan.loops {
                    s.check(plan.checks_save)?;
                }
            }
            Operator::TryTable { ref try_table } => {
                let (params, results) = s.types(try_table.ty);
                let catches = try_table
                    .catches
                    .iter()
                    .map(|catch| {
                        use wasmparser::Catch as C;
                        let (tag, with_exception, to) = match *catch {
                            C::One { tag, label } => (Some(tag), false, label),
                            C::OneRef { tag, label } => (Some(tag), true, label),
                            C::All { label } => (None, false, label),
                            C::AllRef { label } => (None, true, label),
                        };
                        Catch { tag, with_exception, to: label(&s, to), values: s.caught(tag, with_exception) }
                    })
                    .collect();
                let values = s.stack[s.stack.len() - params.len()..].to_vec();
                let label = s.open_block(Kind::TryTable, &params, &results, catches);
                s.open.push(Open { label, params: values, legacy: None });
            }
            Operator::Try { blockty } => {
                let open = s.open_legacy(blockty, &tries[next_try], &landings, function_landing);
                landings[next_try] = open.legacy.as_ref().unwrap().landing;
                next_try += 1;
                s.open.push(open);
            }
            Operator::Catch { .. } | Operator::CatchAll => s.next_clause(reached),
            Operator::Rethrow { relative_depth } => {
                let open = &s.open[s.open.len() - 1 - relative_depth as usize];
                let legacy = open.legacy.as_ref().ok_or("rethrow outside of a clause")?;
                let local_index = legacy.clauses[legacy.next - 1].exception.unwrap();
                s.push_item(Step::Op(Operator::LocalGet { local_index }), 0, &[ValType::EXNREF]);
                s.push_item(Step::Op(Operator::ThrowRef), 1, &[]);
                ends_here = true;
            }
            Operator::Else => {
                let open = s.open.last().unwrap();
                let (block, params) = (open.label, open.params.clone());
                s.push_item(Step::Else { block, reached }, 0, &[]);
                s.scan.blocks[block].has_else = true;
                s.stack.truncate(s.scan.blocks[block].base);
                s.stack.extend(params);
            }
            Operator::End | Operator::Delegate { .. } => {
                let mut open = s.open.pop().unwrap();
                let mut reached = reached;
                if open.legacy.as_ref().is_some_and(|l| l.next == 0) {
                    reached = s.end_legacy_body(&mut open, reached);
                }
                if let (0, Some(landing)) = (open.label, function_landing) {
                    if reached {
                        s.push_item(Step::Op(Operator::Return), ty.results().len(), &[]);
                    }
                    s.end_block(landing, false);
                    s.push_item(Step::Op(Operator::ThrowRef), 1, &[]);
                    reached = false;
                }
                s.end_block(open.label, reached);
            }
            Operator::Br { relative_depth } => {
                let to = label(&s, relative_depth);
                s.branch(to);
                ends_here = true;
            }
            Operator::BrIf { relative_depth } => {
                let to = label(&s, relative_depth);
                let item = s.push_item(Step::BranchIf(to), 1, &[]);
                s.scan.items[item].hint = hint;
            }
            Operator::BrTable { ref targets } => {
                let mut to = Vec::with_capacity(targets.len() as usize + 1);
                for target in targets.targets() {
                    to.push(label(&s, target.map_err(err)?));
                }
                to.push(label(&s, targets.default()));
                s.push_item(Step::BranchTable(to), 1, &[]);
                ends_here = true;
            }
            Operator::BrOnNull { .. }
            | Operator::BrOnNonNull { .. }
            | Operator::BrOnCast { .. }
            | Operator::BrOnCastFail { .. } => return Err("it branches on references".into()),
            // A tail call to the kernel would leave nobody who could continue the call.
            Operator::ReturnCall { function_index } if place_of_call(m, plan, &op) == Some(PlaceKind::Kernel) => {
                let callee = m.func_type(function_index);
                let place = s.place(PlaceKind::Kernel, s.stack.len())?;
                let item = s.push_item(
                    Step::Op(Operator::Call { function_index }),
                    callee.params().len(),
                    callee.results(),
                );
                s.scan.items[item].place = Some(place);
                s.push_item(Step::Op(Operator::Return), ty.results().len(), &[]);
                ends_here = true;
            }
            _ => {
                let (pops, pushes) = arity.ok_or_else(|| format!("it uses an unknown instruction: {op:?}"))?;
                let pushes: Vec<ValType> = (0..pushes as usize)
                    .rev()
                    .map(|depth| validator.get_operand_type(depth).flatten().ok_or("a value has no type"))
                    .collect::<std::result::Result<_, _>>()?;
                ends_here = matches!(
                    op,
                    Operator::Unreachable
                        | Operator::Return
                        | Operator::ReturnCall { .. }
                        | Operator::ReturnCallIndirect { .. }
                        | Operator::ReturnCallRef { .. }
                        | Operator::Throw { .. }
                        | Operator::ThrowRef
                );
                let place = match (ends_here, place_of_call(m, plan, &op)) {
                    (true, _) | (_, None) => None,
                    // The kernel is called again, so it also needs the arguments again.
                    (_, Some(kind @ PlaceKind::Kernel)) => Some(s.place(kind, s.stack.len())?),
                    (_, Some(kind)) => Some(s.place(kind, s.stack.len() - pops as usize)?),
                };
                let item = s.push_item(Step::Op(op), pops as usize, &pushes);
                s.scan.items[item].place = place;
            }
        }
        if ends_here {
            s.dead = Some(0);
        }
    }
    let mut scan = s.scan;
    find_live(&mut scan);
    for place in &scan.places {
        for local in place.live.iter() {
            if cannot_save(scan.locals[local]) {
                return Err("it keeps a reference in a variable during a call".into());
            }
        }
    }
    Ok(scan)
}

/// Finds the variables that are still needed at every place. Goes backwards
/// through the function once, without following the way back to the start of a
/// loop. What a loop needs at its start is then needed everywhere inside it.
fn find_live(scan: &mut Scan) {
    let n = scan.blocks.len();
    let mut at_label: Vec<Set> = vec![Set::default(); n];
    let mut at_else: Vec<Set> = vec![Set::default(); n];
    // Needed by whoever catches an exception that is thrown inside this block
    let mut if_thrown: Vec<Set> = vec![Set::default(); n];
    let mut at_loop: Vec<Option<Set>> = vec![None; n];
    let mut live = Set::default();
    for item in scan.items.iter().rev() {
        let thrown = &if_thrown[item.block];
        match &item.step {
            Step::End { block, reached } => {
                let b = &scan.blocks[*block];
                let mut catchers = thrown.clone();
                for catch in &b.catches {
                    catchers.add(&at_label[catch.to]);
                }
                if_thrown[*block] = catchers;
                if b.kind != Kind::Loop {
                    at_label[*block] = live.clone();
                }
                if !reached {
                    live = Set::default();
                }
            }
            Step::Else { block, reached } => {
                let after = if *reached { at_label[*block].clone() } else { Set::default() };
                at_else[*block] = std::mem::replace(&mut live, after);
            }
            Step::Open(block) => match scan.blocks[*block].kind {
                Kind::If if scan.blocks[*block].has_else => live.add(&at_else[*block]),
                Kind::If => live.add(&at_label[*block]),
                Kind::Loop => at_loop[*block] = Some(live.clone()),
                _ => {}
            },
            Step::Branch(to) => live = at_label[*to].clone(),
            Step::BranchIf(to) => live.add(&at_label[*to]),
            Step::BranchTable(to) => {
                live = Set::default();
                for to in to {
                    live.add(&at_label[*to]);
                }
            }
            Step::Check => live.add(thrown),
            Step::Op(op) => match op {
                Operator::LocalGet { local_index } => live.insert(*local_index as usize),
                Operator::LocalSet { local_index } | Operator::LocalTee { local_index } => {
                    live.remove(*local_index as usize)
                }
                Operator::Unreachable
                | Operator::Return
                | Operator::ReturnCall { .. }
                | Operator::ReturnCallIndirect { .. }
                | Operator::ReturnCallRef { .. } => live = Set::default(),
                Operator::Throw { .. } | Operator::ThrowRef => live = thrown.clone(),
                Operator::Call { .. } | Operator::CallIndirect { .. } | Operator::CallRef { .. } => live.add(thrown),
                _ => {}
            },
        }
        if let Some(place) = item.place {
            scan.places[place].live = live.clone();
        }
    }
    // Outer loops come first in the list.
    let mut around: Vec<Option<BlockId>> = vec![None; n];
    for b in 1..n {
        let outer = around[scan.blocks[b].parent];
        around[b] = outer;
        if let Some(mut needed) = at_loop[b].take() {
            if let Some(outer) = outer {
                needed.add(at_loop[outer].as_ref().unwrap());
            }
            at_loop[b] = Some(needed);
            around[b] = Some(b);
        }
    }
    for item in &scan.items {
        if let (Some(place), Some(inner)) = (item.place, around[item.block]) {
            scan.places[place].live.add(at_loop[inner].as_ref().unwrap());
        }
    }
    scan.live_at_loop = at_loop;
}

/// A set of small numbers
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Set(Vec<u64>);

impl Set {
    pub fn insert(&mut self, x: usize) {
        if self.0.len() <= x / 64 {
            self.0.resize(x / 64 + 1, 0);
        }
        self.0[x / 64] |= 1 << (x % 64);
    }

    pub fn remove(&mut self, x: usize) {
        if let Some(word) = self.0.get_mut(x / 64) {
            *word &= !(1 << (x % 64));
        }
    }

    pub fn add(&mut self, other: &Set) {
        if self.0.len() < other.0.len() {
            self.0.resize(other.0.len(), 0);
        }
        for (a, b) in self.0.iter_mut().zip(&other.0) {
            *a |= b;
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = usize> + '_ {
        self.0.iter().enumerate().flat_map(|(i, &word)| {
            (0..64).filter(move |bit| word >> bit & 1 == 1).map(move |bit| i * 64 + bit)
        })
    }
}

/// One instruction of a function that the loader adds: how many operands it
/// takes, what it leaves, and whether the stack can be saved there.
pub type Small<'a> = (Operator<'a>, usize, Vec<ValType>, Option<PlaceKind>);

/// Describes a function without blocks that the loader itself has made.
pub fn small<'a>(
    m: &Module<'a>,
    params: &[ValType],
    locals: &[ValType],
    results: &[ValType],
    code: Vec<Small<'a>>,
) -> Result<Scan<'a>> {
    let locals = params.iter().chain(locals).copied().collect();
    let mut s = Scanner {
        m,
        scan: Scan { blocks: vec![], items: vec![], values: vec![], places: vec![], locals, live_at_loop: vec![] },
        stack: vec![],
        open: vec![],
        block: 0,
        dead: None,
    };
    s.open_block(Kind::Function, &[], results, vec![]);
    for (op, pops, pushes, place) in code {
        let place = match place {
            None => None,
            Some(kind @ PlaceKind::Kernel) => Some(s.place(kind, s.stack.len())?),
            Some(kind) => Some(s.place(kind, s.stack.len() - pops)?),
        };
        let item = s.push_item(Step::Op(op), pops, &pushes);
        s.scan.items[item].place = place;
    }
    s.end_block(0, true);
    let mut scan = s.scan;
    find_live(&mut scan);
    Ok(scan)
}
