//! Several regions in one wasm module. Compiling a module costs the browser about 100 µs,
//! no matter how small it is.

use crate::emit::{Emitter, FIRST_HELPER, Surroundings};
use crate::places::Places;
use crate::region::{Origin, Region};
use crate::{Doubts, Jumps, Seen, Source, Translate, slot};
use alloc::format;
use alloc::vec::Vec;
use guest::{SLOTS, changes};
use wasm::Type::{I32, I64};
use wasm::{Limits, Module};

/// What a translation depends on, besides the code.
#[derive(Clone, Copy, Default)]
pub struct Options<'a> {
    /// What the addresses of the process can mean, see [`guest::memory_mode`].
    pub memory_mode: u32,
    /// Can the code change without a change of the memory map? See [`guest::changes`].
    pub can_change: bool,
    /// The addresses that the program has jumped to so far, if somebody knows them. Everything
    /// that has never run stays out of the module then.
    pub seen: Option<&'a Seen>,
    /// Where the program's indirect jumps have gone so far, if somebody knows that.
    pub jumps: Option<&'a Jumps>,
    /// Where registers were no addresses, although other regions had expected that.
    pub doubts: Option<&'a Doubts>,
    /// For tests: counts all instructions in a 64-bit number at this offset in the CPU
    /// state. Behind it is another number: when the count has reached that, all regions come
    /// back at once.
    pub count_at: Option<u32>,
    /// For tests: after about how many instructions a loop goes through the dispatcher.
    pub fuel: Option<i32>,
    /// Does this thread have a region for an address already? Then others end there, if they can.
    pub has_region: Option<&'a dyn Fn(u32) -> bool>,
    /// So many of the targets, from the first one on, get a region of their own, even if they are
    /// part of another one.
    pub always: usize,
    /// The module gets no further regions when it has this many instructions. The default is right
    /// for a program that waits for its module.
    pub most: Option<usize>,
}

/// Turns code into modules. It keeps its buffers.
pub struct Translator<A: Translate> {
    /// Only the first ones are part of the current module.
    regions: Vec<Region<A::Instruction>>,
    entries: Vec<u32>,
    /// The region for each entry. Those with a switch can have many.
    region_of: Vec<u32>,
    /// How many regions the current module has.
    count: usize,
    /// The addresses of all blocks in the module.
    covered: Places,
    /// The slots that the module fills.
    slots: Places,
    emitter: Emitter,
    module: Module,
    output: Vec<u8>,
}

const MAX_INSTRUCTIONS: usize = 3000;

/// What `covered` says about an address: a region begins there, or only a block of one.
const ENTRY: u32 = 1;
const INSIDE: u32 = 0;

impl<A: Translate> Translator<A> {
    pub fn new() -> Translator<A> {
        Translator {
            regions: Vec::new(),
            entries: Vec::new(),
            region_of: Vec::new(),
            count: 0,
            covered: Places::new(),
            slots: Places::new(),
            emitter: Emitter::new(A::REGISTERS),
            module: Module::new(),
            output: Vec::new(),
        }
    }

    /// Makes a module with regions for these addresses, or an empty one if there is nothing
    /// to translate. An address that is part of the region of an earlier one does not get
    /// its own: usually, it is only reached through that one. [`Translator::entries`] says
    /// what has become of them.
    ///
    /// The module puts its regions in their slots. If two of them have the same slot, the first
    /// one gets it, and the module exports the other one under its address, as `4005a0`.
    pub fn translate(&mut self, source: &Source, targets: &[u32], options: &Options) -> &[u8] {
        let since = changes::count();
        self.collect(source, targets, options);
        self.slots.clear();
        self.output.clear();
        if self.entries.is_empty() {
            return &self.output;
        }
        let module = &mut self.module;
        module.restart();
        let addresses: Vec<u8> = self.entries.iter().flat_map(|pc| pc.to_le_bytes()).collect();
        module.custom("regions", &addresses);
        let region_type = module.function_type(&[I32, I32, I32], &[I64]);
        let step_type = module.function_type(&[I32, I32], &[I64]);
        let refresh_type = module.function_type(&[], &[]);
        module.import_function("emulator", A::STEP, step_type);
        module.import_function("env", "refresh", refresh_type);
        for helper in A::HELPERS {
            let ty = module.function_type(helper.takes, &[helper.returns]);
            module.import_function("emulator", helper.name, ty);
        }
        let memory = Limits { min: 1, max: Some(1 << 16), shared: true };
        module.import_memory("env", "memory", memory);
        module.import_memory("env", "shared", memory);
        module.import_constant("env", "pages", I32);
        module.import_constant("env", "far", I32);
        let slots = Limits { min: slot(0) + SLOTS, max: None, shared: false };
        module.import_table("env", "table", slots);
        let first_function = FIRST_HELPER + A::HELPERS.len() as u32;
        for region in &mut self.regions[..self.count] {
            let word = options.can_change.then(|| changes::watch(region.places(), since));
            let around = Surroundings {
                entries: &self.entries,
                region_of: &self.region_of,
                first_function,
                region_type,
                memory_mode: options.memory_mode,
                is_valid: word.map(|word| word.as_ptr() as usize as u32),
                count_at: options.count_at,
                fuel: options.fuel,
                doubts: options.doubts.filter(|doubts| !doubts.is_empty()),
            };
            self.emitter.write::<A>(region, &around);
            self.module.function(region_type, &self.emitter.code);
        }
        for (pc, region) in self.entries.iter().zip(&self.region_of) {
            let function = first_function + region;
            if self.slots.get(slot(*pc) as u64).is_none() {
                self.slots.insert(slot(*pc) as u64, 0);
                self.module.element(slot(*pc), function);
            } else {
                self.module.export_function(&format!("{pc:x}"), function);
            }
        }
        self.module.finish(&mut self.output);
        &self.output
    }

    /// The addresses that have a region in the last module.
    pub fn entries(&self) -> &[u32] {
        &self.entries
    }

    /// The number of regions in the last module.
    pub fn count(&self) -> usize {
        self.count
    }

    /// If the region for this address in the last module can be entered at all targets of a switch:
    /// for which of them it was made, and how many there are.
    pub fn open_region(&self, entry: u32) -> Option<(u32, u32)> {
        let place = self.entries.iter().position(|other| *other == entry)?;
        let region = &self.regions[self.region_of[place] as usize];
        region.is_open.then(|| (region.blocks[0].pc, region.switches[0].targets.len() as u32))
    }

    /// Is there a block at this address in the last module, in the region of another one?
    pub fn covers(&self, pc: u32) -> bool {
        self.covered.get(pc as u64).is_some()
    }

    fn collect(&mut self, source: &Source, targets: &[u32], options: &Options) {
        let Options { seen, jumps, can_change, has_region, .. } = *options;
        let origin = Origin { source, seen, jumps, can_change, has_region };
        self.entries.clear();
        self.region_of.clear();
        self.count = 0;
        self.covered.clear();
        let mut size = 0;
        for (place, target) in targets.iter().enumerate() {
            let found = self.covered.get(*target as u64);
            let is_there =
                if place < options.always { found == Some(ENTRY) } else { found.is_some() };
            if is_there || !source.contains(*target) {
                continue;
            }
            let index = self.count;
            if index == self.regions.len() {
                self.regions.push(Region::new());
            }
            let region = &mut self.regions[index];
            region.collect::<A>(origin, *target);
            size += region.instructions.len();
            self.count += 1;
            for entry in region.entrances(*target) {
                // Another region in this module can have it, too, but not as its own.
                if self.covered.get(entry as u64) != Some(ENTRY) {
                    self.covered.insert(entry as u64, ENTRY);
                    self.entries.push(entry);
                    self.region_of.push(index as u32);
                }
            }
            for pc in region.own_blocks() {
                if self.covered.get(pc as u64).is_none() {
                    self.covered.insert(pc as u64, INSIDE);
                }
            }
            if size > options.most.unwrap_or(MAX_INSTRUCTIONS) {
                return;
            }
        }
    }
}

impl<A: Translate> Default for Translator<A> {
    fn default() -> Self {
        Translator::new()
    }
}
