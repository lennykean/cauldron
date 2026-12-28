//! Writes one version of a function.
//!
//! A function that can be on a saved stack gets two versions. Both save their
//! variables in the same way, when the kernel throws the exception `save`:
//!
//! - The **normal** version is the original code with almost nothing added.
//! - The **rebuild** version continues where a saved function was. It reads the
//!   variables back and jumps into the middle of the code.
//!
//! wasm can only jump out of blocks, not into them. In the rebuild version, all
//! blocks that contain such a place therefore start at the top of the function
//! (or of the loop around them), where one jump table can reach every place:
//!
//! ```text
//! original                 rebuild version
//!
//! a                        block $after
//! block $x                   block $x
//!   b                          block $place
//!   call $f                      br_table $target ...    ;; to $place, or go on
//!   c                            a
//! end                            b
//! d                              call $f
//!                                br $after'
//!                              end $place
//!                              rebuild the function that was called here
//!                              ...
//! ```
//!
//! Moving the start of a block changes nothing, except for values that are on
//! the operand stack at that point. They go through local variables instead. Each
//! position on the stack has its own variable, called its slot.

use crate::module::{Result, err};
use crate::options::{FlagPlace, FlagRead, Options};
use crate::renumber::Renumber;
use crate::scan::{BlockId, Kind, PlaceKind, Scan, Step};
use std::collections::HashMap;
use wasm_encoder::reencode::Reencode;
use wasm_encoder::{BlockType, Catch, Encode, Instruction as I, MemArg, MemArgTarget, ValType};
use wasmparser::{Operator, ValType as V};

/// The saved stack goes into the program's own memory. The kernel lends it the
/// end of that memory for a moment, and puts the old content back afterwards. The
/// program never gets a memory of the kernel, and only ever reads the flags.
pub const STACK_MEMORY: u32 = 0;

/// Numbers of the things that the loader adds to the module
pub struct Added {
    pub checkin: u32,
    pub grow: Option<u32>,
    /// The small memory with the flags of all processes in the container
    pub flags: u32,
    /// Global with the address of this process's flag
    pub flag: u32,
    /// Global with the end of the saved stack
    pub top: u32,
    pub save_tag: u32,
    pub rebuild_table: u32,
    /// Functions that write a caught exception to memory, and read it back
    pub save_exception: u32,
    pub load_exception: u32,
    /// Room that an exception needs
    pub exception_size: u32,
}

/// Function types that the loader needs in addition to those of the program
#[derive(Default)]
pub struct Types {
    first: u32,
    pub added: Vec<(Vec<ValType>, Vec<ValType>)>,
    known: HashMap<(Vec<ValType>, Vec<ValType>), u32>,
}

impl Types {
    pub fn new(first: u32) -> Self {
        Types { first, ..Default::default() }
    }

    pub fn function(&mut self, params: &[ValType], results: &[ValType]) -> u32 {
        let key = (params.to_vec(), results.to_vec());
        if let Some(&index) = self.known.get(&key) {
            return index;
        }
        let index = self.first + self.added.len() as u32;
        self.added.push(key.clone());
        self.known.insert(key, index);
        index
    }
}

pub fn memarg(memory: u32, offset: u32, align: u32) -> MemArg {
    MemArg { offset: offset as u64, align, target: MemArgTarget::Memory(memory), ordering: None }
}

/// The body of a function without its local variables
#[derive(Default)]
pub struct Code {
    pub bytes: Vec<u8>,
    /// Position and value of every branch hint
    pub hints: Vec<(usize, u32)>,
}

impl Code {
    pub fn add(&mut self, instruction: &I) -> &mut Self {
        instruction.encode(&mut self.bytes);
        self
    }

    /// Puts the local variables in front. Hints count from there.
    pub fn finish(self, locals: &[ValType]) -> (Vec<u8>, Vec<wasm_encoder::BranchHint>) {
        let mut body = wasm_encoder::Function::new_with_locals_types(locals.iter().copied()).into_raw_body();
        let start = body.len();
        body.extend(self.bytes);
        let hints = self
            .hints
            .into_iter()
            .map(|(at, value)| wasm_encoder::BranchHint {
                branch_func_offset: (start + at) as u32,
                branch_hint_value: value,
            })
            .collect();
        (body, hints)
    }

    /// `if (flag)`, or the test alone
    pub fn read_flag(&mut self, opts: &Options, added: &Added) {
        let (memory, offset) = match opts.flag {
            FlagPlace::Flags => {
                self.add(&I::GlobalGet(added.flag));
                (added.flags, 0)
            }
            FlagPlace::Program { address } => {
                self.add(&I::I32Const(0));
                (0, address)
            }
        };
        self.add(&match opts.read {
            FlagRead::AtomicByte => I::I32AtomicLoad8U(memarg(memory, offset, 0)),
            FlagRead::AtomicWord => I::I32AtomicLoad(memarg(memory, offset, 2)),
            FlagRead::Plain => I::I32Load(memarg(memory, offset, 2)),
        });
    }

    pub fn hint(&mut self, wanted: bool, value: u32) {
        if wanted {
            self.hints.push((self.bytes.len(), value));
        }
    }

    pub fn check(&mut self, opts: &Options, added: &Added, note: impl FnOnce(&mut Self)) {
        self.read_flag(opts, added);
        self.hint(opts.hints, 0);
        self.add(&I::If(BlockType::Empty));
        note(self);
        self.add(&I::Call(added.checkin)).add(&I::End);
    }

    pub fn store(&mut self, added: &Added, ty: ValType, offset: u32) {
        let arg = |align| memarg(STACK_MEMORY, offset, align);
        match ty {
            ValType::I32 => self.add(&I::I32Store(arg(2))),
            ValType::I64 => self.add(&I::I64Store(arg(2))),
            ValType::F32 => self.add(&I::F32Store(arg(2))),
            ValType::F64 => self.add(&I::F64Store(arg(2))),
            ValType::V128 => self.add(&I::V128Store(arg(2))),
            // The function takes the exception and an address, in the other order.
            ValType::Ref(_) => self.add(&I::I32Const(offset as i32)).add(&I::Call(added.save_exception)),
        };
    }

    pub fn load(&mut self, added: &Added, ty: ValType, offset: u32) {
        let arg = |align| memarg(STACK_MEMORY, offset, align);
        match ty {
            ValType::I32 => self.add(&I::I32Load(arg(2))),
            ValType::I64 => self.add(&I::I64Load(arg(2))),
            ValType::F32 => self.add(&I::F32Load(arg(2))),
            ValType::F64 => self.add(&I::F64Load(arg(2))),
            ValType::V128 => self.add(&I::V128Load(arg(2))),
            ValType::Ref(_) => self.add(&I::I32Const(offset as i32)).add(&I::Call(added.load_exception)),
        };
    }

    /// Rebuilds the function that the current one had called. The last thing on
    /// the saved stack is its number.
    pub fn rebuild_next(&mut self, added: &Added, types: &mut Types, results: &[ValType]) {
        self.add(&I::GlobalGet(added.top)).add(&I::I32Const(4)).add(&I::I32Sub);
        self.add(&I::I32Load(memarg(STACK_MEMORY, 0, 2)));
        let type_index = types.function(&[], results);
        self.add(&I::CallIndirect { type_index, table_index: added.rebuild_table });
    }
}

pub fn size_of(ty: ValType, added: &Added) -> u32 {
    match ty {
        ValType::I32 | ValType::F32 => 4,
        ValType::I64 | ValType::F64 => 8,
        ValType::V128 => 16,
        ValType::Ref(_) => added.exception_size,
    }
}

/// The variables of a function. Its versions share them.
pub struct Layout {
    /// Types of all variables, first those of the program
    pub locals: Vec<ValType>,
    slots: HashMap<(usize, V), u32>,
    /// Which call or check-in the function is in. Counts from 1.
    place: u32,
    /// Where the rebuild version has to go. 0 once it is there.
    target: u32,
    temp: u32,
    /// What is saved: variable, type and position
    pub frame: Vec<(u32, ValType, u32)>,
    /// Size of all that, with the place and the function's number at the end
    pub frame_size: u32,
}

impl Layout {
    pub fn new(scan: &Scan, map: &mut Renumber, added: &Added) -> Result<Self> {
        let mut layout = Layout {
            locals: map.val_types(scan.locals.clone()).map_err(err)?,
            slots: HashMap::new(),
            place: 0,
            target: 0,
            temp: 0,
            frame: Vec::new(),
            frame_size: 0,
        };
        [layout.place, layout.target, layout.temp] = [ValType::I32; 3].map(|ty| layout.add(ty));
        let mut live = crate::scan::Set::default();
        for place in &scan.places {
            live.add(&place.live);
        }
        let mut saved: Vec<u32> = live.iter().map(|local| local as u32).collect();
        for place in &scan.places {
            for (depth, ty) in place.operands.iter().enumerate() {
                let slot = layout.slot(depth, *ty, map)?;
                if !saved.contains(&slot) {
                    saved.push(slot);
                }
            }
        }
        for local in saved {
            let ty = layout.locals[local as usize];
            layout.frame.push((local, ty, layout.frame_size));
            layout.frame_size += size_of(ty, added);
        }
        layout.frame_size += 8;
        Ok(layout)
    }

    fn add(&mut self, ty: ValType) -> u32 {
        self.locals.push(ty);
        self.locals.len() as u32 - 1
    }

    /// The variable for values of this type at this position on the stack
    fn slot(&mut self, depth: usize, ty: V, map: &mut Renumber) -> Result<u32> {
        if let Some(&slot) = self.slots.get(&(depth, ty)) {
            return Ok(slot);
        }
        let encoded = match ty {
            V::Ref(r) if !r.is_nullable() => None,
            ty => map.val_type(ty).ok(),
        };
        let slot = self.add(encoded.ok_or("it keeps a typed reference on the stack")?);
        self.slots.insert((depth, ty), slot);
        Ok(slot)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Version {
    /// This function is never on a saved stack.
    Plain,
    Normal,
    Rebuild,
}

/// Something that a branch can go to
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Label {
    Block(BlockId),
    /// Start of the `else` part of an `if` that has become blocks
    Else(BlockId),
    /// Continue at this place
    Place(usize),
    /// Right after this place
    After(usize),
    /// Go into this loop or `try_table`, to a place inside it
    Into(BlockId),
    /// After a `try_table`
    Skip(BlockId),
    /// Where a `try_table` hands over an exception
    Land(BlockId, usize),
    /// The code that saves the variables
    Save,
    Other(usize),
}

#[derive(Clone, Copy)]
struct Operand {
    ty: V,
    /// Its slot has the same value.
    in_slot: bool,
}

/// A part of the code that has to be entered from the top: the function itself,
/// a loop or a `try_table`. The blocks in it can all start at the top.
#[derive(Default)]
struct Region {
    /// Everything in it that a branch can go to, in the order of the code
    labels: Vec<Label>,
    /// The first place in it, and where to go for each
    first: usize,
    places: Vec<Label>,
}

pub struct Emitter<'e, 'a> {
    scan: &'e Scan<'a>,
    layout: &'e mut Layout,
    map: &'e mut Renumber,
    types: &'e mut Types,
    added: &'e Added,
    opts: &'e Options,
    version: Version,
    code: Code,
    /// Open blocks in the written code
    labels: Vec<Label>,
    position: HashMap<Label, usize>,
    /// The operands. Those from `in_code` on are on wasm's operand stack, the
    /// others only in their slots.
    stack: Vec<Operand>,
    in_code: usize,
    /// Blocks whose start moves to the top of their region
    flat: Vec<bool>,
    regions: HashMap<BlockId, Region>,
    /// The innermost open block
    block: BlockId,
    /// Operands at the start of each `if`, for its `else`
    at_if: HashMap<BlockId, Vec<Operand>>,
}

impl<'e, 'a> Emitter<'e, 'a> {
    pub fn new(
        scan: &'e Scan<'a>,
        layout: &'e mut Layout,
        map: &'e mut Renumber,
        types: &'e mut Types,
        added: &'e Added,
        opts: &'e Options,
        version: Version,
    ) -> Self {
        Emitter {
            scan,
            layout,
            map,
            types,
            added,
            opts,
            version,
            code: Code::default(),
            labels: Vec::new(),
            position: HashMap::new(),
            stack: Vec::new(),
            in_code: 0,
            flat: vec![false; scan.blocks.len()],
            regions: HashMap::new(),
            block: 0,
            at_if: HashMap::new(),
        }
    }

    /// `id` is the number of this function in the table of rebuild versions.
    pub fn write(mut self, id: u32) -> Result<Code> {
        let saves = self.version != Version::Plain;
        if self.version == Version::Rebuild {
            self.find_regions();
            self.read_frame();
        }
        if saves {
            self.open(Label::Save, &I::Block(BlockType::Empty));
            let results = self.block_type(&[], &self.scan.blocks[0].results)?;
            let catch = Catch::One { tag: self.added.save_tag, label: self.depth(Label::Save) };
            self.open(Label::Block(0), &I::TryTable(results, [catch][..].into()));
        } else {
            self.label(Label::Block(0));
        }
        if self.flat[0] {
            self.enter_region(0);
        }
        for i in 1..self.scan.items.len() {
            self.item(i)?;
        }
        if saves {
            // The results of the function are on the stack.
            self.code.add(&I::Return);
            self.close(Label::Save);
            self.write_frame(id);
            self.code.add(&I::End);
        }
        debug_assert!(self.labels.is_empty());
        Ok(self.code)
    }

    // --- Saved variables

    fn write_frame(&mut self, id: u32) {
        let (temp, place, size) = (self.layout.temp, self.layout.place, self.layout.frame_size);
        self.code.add(&I::GlobalGet(self.added.top)).add(&I::LocalSet(temp));
        for &(local, ty, offset) in &self.layout.frame {
            if let ValType::Ref(_) = ty {
                self.code.add(&I::LocalGet(local)).add(&I::LocalGet(temp));
            } else {
                self.code.add(&I::LocalGet(temp)).add(&I::LocalGet(local));
            }
            self.code.store(self.added, ty, offset);
        }
        self.code.add(&I::LocalGet(temp)).add(&I::LocalGet(place));
        self.code.store(self.added, ValType::I32, size - 8);
        self.code.add(&I::LocalGet(temp)).add(&I::I32Const(id as i32));
        self.code.store(self.added, ValType::I32, size - 4);
        self.code.add(&I::LocalGet(temp)).add(&I::I32Const(size as i32)).add(&I::I32Add);
        self.code.add(&I::GlobalSet(self.added.top)).add(&I::Throw(self.added.save_tag));
    }

    fn read_frame(&mut self) {
        let (temp, size) = (self.layout.temp, self.layout.frame_size);
        self.code.add(&I::GlobalGet(self.added.top)).add(&I::I32Const(size as i32)).add(&I::I32Sub);
        self.code.add(&I::LocalTee(temp)).add(&I::GlobalSet(self.added.top));
        for &(local, ty, offset) in &self.layout.frame {
            self.code.add(&I::LocalGet(temp));
            self.code.load(self.added, ty, offset);
            self.code.add(&I::LocalSet(local));
        }
        self.code.add(&I::LocalGet(temp));
        self.code.load(self.added, ValType::I32, size - 8);
        self.code.add(&I::LocalSet(self.layout.target));
    }

    // --- Blocks in the written code

    fn block_type(&mut self, params: &[V], results: &[V]) -> Result<BlockType> {
        let params = self.map.val_types(params.to_vec()).map_err(err)?;
        let results = self.map.val_types(results.to_vec()).map_err(err)?;
        Ok(match (&params[..], &results[..]) {
            ([], []) => BlockType::Empty,
            ([], [ty]) => BlockType::Result(*ty),
            _ => BlockType::FunctionType(self.types.function(&params, &results)),
        })
    }

    fn label(&mut self, label: Label) {
        self.position.insert(label, self.labels.len());
        self.labels.push(label);
    }

    fn open(&mut self, label: Label, instruction: &I) {
        self.code.add(instruction);
        self.label(label);
    }

    fn close(&mut self, label: Label) {
        self.code.add(&I::End);
        let innermost = self.labels.pop();
        debug_assert_eq!(innermost, Some(label));
        self.position.remove(&label);
    }

    fn depth(&self, label: Label) -> u32 {
        (self.labels.len() - 1 - self.position[&label]) as u32
    }

    fn other(&self) -> Label {
        Label::Other(self.labels.len())
    }

    // --- Regions

    fn find_regions(&mut self) {
        let scan = self.scan;
        // Blocks with a place inside move their start.
        for item in scan.items.iter().filter(|item| item.place.is_some()) {
            self.flatten(item.block);
        }
        // So do those between a `try_table` and such a block that it branches to:
        // the exception's values have to go into slots on the way.
        loop {
            let handler = (1..scan.blocks.len()).find(|&b| {
                !self.flat[b] && scan.blocks[b].catches.iter().any(|c| c.to != 0 && self.flat[c.to])
            });
            match handler {
                Some(b) => self.flatten(b),
                None => break,
            }
        }
        let mut open = vec![0];
        self.regions.insert(0, Region::default());
        for (i, item) in scan.items.iter().enumerate() {
            let region = *open.last().unwrap();
            if let Some(place) = item.place {
                let labels = &mut self.regions.get_mut(&region).unwrap().labels;
                labels.push(Label::Place(place));
                if scan.places[place].kind != PlaceKind::Kernel {
                    labels.push(Label::After(place));
                }
                // In the regions around it, the way there leads into the next one.
                for (n, r) in open.iter().enumerate() {
                    let way = open.get(n + 1).map_or(Label::Place(place), |&inner| Label::Into(inner));
                    let region = self.regions.get_mut(r).unwrap();
                    if region.places.is_empty() {
                        region.first = place;
                    }
                    region.places.push(way);
                }
            }
            match item.step {
                Step::Open(b) if self.flat[b] && b != 0 => {
                    let kind = scan.blocks[b].kind;
                    if matches!(kind, Kind::Loop | Kind::TryTable) {
                        let has_places = scan.items[i..scan.blocks[b].items.end].iter().any(|i| i.place.is_some());
                        if has_places {
                            self.regions.get_mut(&region).unwrap().labels.push(Label::Into(b));
                        }
                        self.regions.insert(b, Region::default());
                        open.push(b);
                    }
                }
                Step::Else { block, .. } if self.flat[block] => {
                    self.regions.get_mut(&region).unwrap().labels.push(Label::Else(block));
                }
                Step::End { block, .. } if self.flat[block] => {
                    if open.last() == Some(&block) {
                        open.pop();
                    } else {
                        self.regions.get_mut(&region).unwrap().labels.push(Label::Block(block));
                    }
                }
                _ => {}
            }
        }
    }

    fn flatten(&mut self, mut block: BlockId) {
        while !std::mem::replace(&mut self.flat[block], true) {
            block = self.scan.blocks[block].parent;
        }
    }

    /// At the top of a region: starts all its blocks, and goes to the place where
    /// the function has to continue, if that is inside this region.
    fn enter_region(&mut self, block: BlockId) {
        let Region { labels, first, places } = std::mem::take(self.regions.get_mut(&block).unwrap());
        for &label in labels.iter().rev() {
            self.open(label, &I::Block(BlockType::Empty));
        }
        if places.is_empty() {
            return;
        }
        let target = self.layout.target;
        let stay = self.other();
        self.open(stay, &I::Block(BlockType::Empty));
        self.code.add(&I::LocalGet(target)).add(&I::I32Eqz);
        self.code.hint(self.opts.hints, 1);
        self.code.add(&I::BrIf(0));
        self.code.add(&I::LocalGet(target)).add(&I::I32Const(first as i32 + 1)).add(&I::I32Sub);
        let depths: Vec<u32> = places.iter().map(|&label| self.depth(label)).collect();
        self.code.add(&I::BrTable(depths.into(), 0));
        self.close(stay);
    }

    // --- Operands

    fn slot(&mut self, depth: usize) -> Result<u32> {
        self.layout.slot(depth, self.stack[depth].ty, self.map)
    }

    /// Notes the values that an instruction has left on the stack, and copies
    /// those to their slots that have to be saved.
    fn push_values(&mut self, values: std::ops::Range<usize>) -> Result<()> {
        let first = self.stack.len();
        let mut lowest = None;
        for value in &self.scan.values[values] {
            if value.keep && self.version != Version::Plain {
                lowest.get_or_insert(self.stack.len());
            }
            self.stack.push(Operand { ty: value.ty, in_slot: false });
        }
        let Some(lowest) = lowest else { return Ok(()) };
        debug_assert!(lowest >= first);
        let top = self.stack.len() - 1;
        for depth in (lowest..=top).rev() {
            let slot = self.slot(depth)?;
            self.code.add(&if lowest == top { I::LocalTee(slot) } else { I::LocalSet(slot) });
            self.stack[depth].in_slot = true;
        }
        if lowest < top {
            self.get_slots(lowest..top + 1)?;
        }
        Ok(())
    }

    /// Moves the top `n` operands to their slots.
    fn pop_to_slots(&mut self, n: usize) -> Result<()> {
        for depth in (self.stack.len() - n..self.stack.len()).rev() {
            if self.stack[depth].in_slot {
                self.code.add(&I::Drop);
            } else {
                let slot = self.slot(depth)?;
                self.code.add(&I::LocalSet(slot));
                self.stack[depth].in_slot = true;
            }
        }
        Ok(())
    }

    fn get_slots(&mut self, depths: std::ops::Range<usize>) -> Result<()> {
        for depth in depths {
            let slot = self.slot(depth)?;
            self.code.add(&I::LocalGet(slot));
        }
        Ok(())
    }

    /// Moves all operands to their slots, so that a block can start or end here.
    fn flush(&mut self) -> Result<()> {
        self.pop_to_slots(self.stack.len() - self.in_code)?;
        self.in_code = self.stack.len();
        Ok(())
    }

    /// Brings back the operands that the current block can use.
    fn load(&mut self) -> Result<()> {
        let base = self.scan.blocks[self.block].base;
        self.get_slots(base..self.stack.len())?;
        self.in_code = base;
        Ok(())
    }

    /// After the end of a block: its results are in their slots.
    fn results_in_slots(&mut self, block: BlockId) {
        let b = &self.scan.blocks[block];
        self.stack.truncate(b.base);
        self.stack.extend(b.results.iter().map(|&ty| Operand { ty, in_slot: true }));
        self.in_code = self.stack.len();
    }

    // --- Branches

    /// Whether the values for this block travel in slots. The function itself
    /// takes its results from the stack.
    fn uses_slots(&self, to: BlockId) -> bool {
        self.flat[to] && to != 0
    }

    /// Branches to a block. The values for it are on wasm's operand stack.
    fn branch(&mut self, to: BlockId) -> Result<()> {
        let b = &self.scan.blocks[to];
        if self.uses_slots(to) {
            for (i, &ty) in b.label().iter().enumerate().rev() {
                let slot = self.layout.slot(b.base + i, ty, self.map)?;
                self.code.add(&I::LocalSet(slot));
            }
        }
        self.code.add(&I::Br(self.depth(Label::Block(to))));
        Ok(())
    }

    fn branch_if(&mut self, to: BlockId, hint: Option<u32>) -> Result<()> {
        let b = &self.scan.blocks[to];
        let n = b.label().len();
        self.stack.pop();
        let bottom = self.stack.len() - n;
        let temp = self.layout.temp;
        let moves = self.uses_slots(to) && n > 0;
        if moves {
            self.code.add(&I::LocalSet(temp));
            self.pop_to_slots(n)?;
            self.code.add(&I::LocalGet(temp));
        }
        if let Some(hint) = hint {
            self.code.hint(true, hint);
        }
        if moves && bottom != b.base {
            let label = self.other();
            self.open(label, &I::If(BlockType::Empty));
            self.get_slots(bottom..bottom + n)?;
            self.branch(to)?;
            self.close(label);
        } else {
            self.code.add(&I::BrIf(self.depth(Label::Block(to))));
        }
        if moves {
            self.get_slots(bottom..bottom + n)?;
        }
        Ok(())
    }

    fn branch_table(&mut self, targets: &[BlockId]) -> Result<()> {
        let n = self.scan.blocks[targets[0]].label().len();
        self.stack.pop();
        if n == 0 || !targets.iter().any(|&to| self.uses_slots(to)) {
            let depths: Vec<u32> = targets.iter().map(|&to| self.depth(Label::Block(to))).collect();
            let (default, depths) = depths.split_last().unwrap();
            self.code.add(&I::BrTable(depths.into(), *default));
            return Ok(());
        }
        // Every target needs the values in other slots, so each gets its own code.
        let temp = self.layout.temp;
        self.code.add(&I::LocalSet(temp));
        let bottom = self.stack.len() - n;
        self.pop_to_slots(n)?;
        let mut different: Vec<BlockId> = targets.to_vec();
        different.sort_unstable();
        different.dedup();
        let mut opened = HashMap::new();
        for &to in different.iter().rev() {
            let label = self.other();
            self.open(label, &I::Block(BlockType::Empty));
            opened.insert(to, label);
        }
        let depths: Vec<u32> = targets.iter().map(|to| self.depth(opened[to])).collect();
        let (default, depths) = depths.split_last().unwrap();
        self.code.add(&I::LocalGet(temp)).add(&I::BrTable(depths.into(), *default));
        for &to in &different {
            self.close(opened[&to]);
            self.get_slots(bottom..bottom + n)?;
            self.branch(to)?;
        }
        Ok(())
    }

    // --- The code itself

    fn note_place(&mut self, place: usize) {
        self.code.add(&I::I32Const(place as i32 + 1)).add(&I::LocalSet(self.layout.place));
    }

    fn arrived(&mut self) {
        self.code.add(&I::I32Const(0)).add(&I::LocalSet(self.layout.target));
    }

    fn op(&mut self, op: &Operator<'a>) -> Result<()> {
        match (op, self.added.grow) {
            (Operator::MemoryGrow { mem: 0 }, Some(grow)) => self.code.add(&I::Call(grow)),
            _ => {
                let instruction = self.map.instruction(op.clone()).map_err(err)?;
                self.code.add(&instruction)
            }
        };
        Ok(())
    }

    fn item(&mut self, i: usize) -> Result<()> {
        let scan = self.scan;
        let item = &scan.items[i];
        let saves = self.version != Version::Plain;
        let rebuild = self.version == Version::Rebuild;
        match &item.step {
            Step::Op(op) => {
                let place = item.place.filter(|_| saves);
                let bottom = self.stack.len() - item.pops;
                match place {
                    Some(place) if rebuild && scan.places[place].kind == PlaceKind::Kernel => {
                        // Continuing means calling the kernel once more, with the
                        // same arguments.
                        self.flush()?;
                        self.close(Label::Place(place));
                        self.arrived();
                        self.note_place(place);
                        self.load()?;
                        self.op(op)?;
                        self.stack.truncate(bottom);
                        self.push_values(item.pushes.clone())?;
                    }
                    Some(place) if rebuild => {
                        self.note_place(place);
                        self.op(op)?;
                        let results = &scan.values[item.pushes.clone()];
                        let operands = results.iter().map(|v| Operand { ty: v.ty, in_slot: false });
                        self.stack.truncate(bottom);
                        self.stack.extend(operands.clone());
                        self.flush()?;
                        self.code.add(&I::Br(self.depth(Label::After(place))));
                        self.close(Label::Place(place));
                        self.arrived();
                        self.note_place(place);
                        let types = results.iter().map(|v| v.ty).collect();
                        let types = self.map.val_types(types).map_err(err)?;
                        self.code.rebuild_next(self.added, self.types, &types);
                        self.stack.truncate(bottom);
                        self.stack.extend(operands);
                        self.pop_to_slots(results.len())?;
                        self.close(Label::After(place));
                        self.load()?;
                    }
                    _ => {
                        if let Some(place) = place {
                            self.note_place(place);
                        }
                        self.op(op)?;
                        self.stack.truncate(bottom);
                        self.push_values(item.pushes.clone())?;
                    }
                }
            }
            Step::Check => {
                match item.place.filter(|_| saves) {
                    Some(place) if rebuild => {
                        self.flush()?;
                        self.code.read_flag(self.opts, self.added);
                        self.code.hint(self.opts.hints, 0);
                        self.code.add(&I::BrIf(self.depth(Label::Place(place))));
                        self.code.add(&I::Br(self.depth(Label::After(place))));
                        self.close(Label::Place(place));
                        self.arrived();
                        self.note_place(place);
                        self.code.add(&I::Call(self.added.checkin));
                        self.close(Label::After(place));
                        self.load()?;
                    }
                    place => {
                        let variable = self.layout.place;
                        self.code.check(self.opts, self.added, |code| {
                            if let Some(place) = place {
                                code.add(&I::I32Const(place as i32 + 1)).add(&I::LocalSet(variable));
                            }
                        });
                    }
                }
            }
            Step::Open(block) => self.open_block(*block, item)?,
            Step::Else { block, reached } => self.else_part(*block, *reached)?,
            Step::End { block, reached } => self.end_block(*block, *reached, item)?,
            Step::Branch(to) => self.branch(*to)?,
            Step::BranchIf(to) => self.branch_if(*to, item.hint)?,
            Step::BranchTable(to) => self.branch_table(to)?,
        }
        Ok(())
    }

    /// The clauses of a `try_table`. A clause that catches everything must not
    /// catch the kernel's request to save the stack.
    fn catches(&mut self, block: BlockId, to: impl Fn(&Self, usize) -> u32) -> Vec<Catch> {
        let mut catches = Vec::new();
        let mut save = self.version != Version::Plain;
        for (i, catch) in self.scan.blocks[block].catches.iter().enumerate() {
            let label = to(self, i);
            if catch.tag.is_none() && std::mem::take(&mut save) {
                catches.push(Catch::One { tag: self.added.save_tag, label: self.depth(Label::Save) });
            }
            catches.push(match (catch.tag.map(|tag| self.map.tag(tag)), catch.with_exception) {
                (Some(tag), false) => Catch::One { tag, label },
                (Some(tag), true) => Catch::OneRef { tag, label },
                (None, false) => Catch::All { label },
                (None, true) => Catch::AllRef { label },
            });
        }
        catches
    }

    fn open_block(&mut self, block: BlockId, item: &crate::scan::Item) -> Result<()> {
        let b = &self.scan.blocks[block];
        self.block = block;
        if b.kind == Kind::If {
            self.stack.pop();
            self.at_if.insert(block, self.stack[b.base..].to_vec());
        }
        if !self.flat[block] {
            let ty = self.block_type(&b.params, &b.results)?;
            match b.kind {
                Kind::Block => self.open(Label::Block(block), &I::Block(ty)),
                Kind::Loop => {
                    self.open(Label::Block(block), &I::Loop(ty));
                    self.stack.truncate(b.base);
                    self.push_values(item.pushes.clone())?;
                }
                Kind::If => {
                    if let Some(hint) = item.hint {
                        self.code.hint(true, hint);
                    }
                    self.open(Label::Block(block), &I::If(ty));
                }
                Kind::TryTable => {
                    let catches = self.catches(block, |e, i| {
                        e.depth(Label::Block(e.scan.blocks[block].catches[i].to))
                    });
                    self.open(Label::Block(block), &I::TryTable(ty, catches.into()));
                }
                Kind::Function => unreachable!(),
            }
            return Ok(());
        }
        // The start of the block is at the top of the region. Here, only the
        // operands have to move to where the end of the block expects them.
        match b.kind {
            Kind::Block => self.flush()?,
            Kind::If => {
                if self.stack.len() > self.in_code {
                    self.code.add(&I::LocalSet(self.layout.temp));
                    self.flush()?;
                    self.code.add(&I::LocalGet(self.layout.temp));
                }
                self.code.add(&I::I32Eqz);
                if let Some(hint) = item.hint {
                    self.code.hint(true, 1 - hint);
                }
                let otherwise = if b.has_else { Label::Else(block) } else { Label::Block(block) };
                self.code.add(&I::BrIf(self.depth(otherwise)));
            }
            Kind::Loop => {
                self.flush()?;
                self.go_into(block);
                self.open(Label::Block(block), &I::Loop(BlockType::Empty));
                self.enter_region(block);
            }
            Kind::TryTable => {
                self.flush()?;
                self.go_into(block);
                self.open(Label::Skip(block), &I::Block(BlockType::Empty));
                for (i, catch) in b.catches.iter().enumerate().rev() {
                    let ty = self.block_type(&[], &catch.values)?;
                    self.open(Label::Land(block, i), &I::Block(ty));
                }
                let catches = self.catches(block, |e, i| e.depth(Label::Land(block, i)));
                self.open(Label::Block(block), &I::TryTable(BlockType::Empty, catches.into()));
                self.enter_region(block);
            }
            Kind::Function => unreachable!(),
        }
        self.load()
    }

    /// The outer regions branch to here, on the way to a place inside this one.
    fn go_into(&mut self, block: BlockId) {
        if self.position.contains_key(&Label::Into(block)) {
            self.close(Label::Into(block));
        }
    }

    fn else_part(&mut self, block: BlockId, reached: bool) -> Result<()> {
        let operands = self.at_if.remove(&block).unwrap();
        let base = self.scan.blocks[block].base;
        if self.flat[block] {
            if reached {
                self.flush()?;
                self.code.add(&I::Br(self.depth(Label::Block(block))));
            }
            self.close(Label::Else(block));
        } else {
            self.code.add(&I::Else);
        }
        self.stack.truncate(base);
        self.stack.extend(operands);
        if self.flat[block] {
            for operand in &mut self.stack[base..] {
                operand.in_slot = true;
            }
            self.in_code = self.stack.len();
            self.load()?;
        }
        Ok(())
    }

    fn end_block(&mut self, block: BlockId, reached: bool, item: &crate::scan::Item) -> Result<()> {
        let b = &self.scan.blocks[block];
        self.block = b.parent;
        if !self.flat[block] || block == 0 {
            if block == 0 && self.version == Version::Plain {
                self.code.add(&I::End);
                self.labels.pop();
            } else {
                self.close(Label::Block(block));
            }
            self.stack.truncate(b.base);
            return self.push_values(item.pushes.clone());
        }
        if reached {
            self.flush()?;
        }
        match b.kind {
            Kind::Block | Kind::If | Kind::Loop => self.close(Label::Block(block)),
            Kind::TryTable => {
                self.close(Label::Block(block));
                // Even if the code before does not run into the end, a branch to the
                // `try_table` can arrive here.
                self.code.add(&I::Br(self.depth(Label::Skip(block))));
                for (i, catch) in b.catches.iter().enumerate() {
                    self.close(Label::Land(block, i));
                    self.branch(catch.to)?;
                }
                self.close(Label::Skip(block));
            }
            Kind::Function => unreachable!(),
        }
        self.results_in_slots(block);
        self.load()
    }
}
