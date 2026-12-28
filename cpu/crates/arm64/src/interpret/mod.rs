//! The interpreter. It runs all code that is not hot, and every instruction that the
//! translator does not know.
//!
//! The upper 11 bits of an instruction nearly always say what it is. So a table with 2048
//! entries turns them into a number, and one `match` goes to the code for it. Each variant
//! has code of its own, for example `add` with 32 bits and with 64 bits.
//!
//! This exists twice: [`step`] knows everything. [`common`] is a loop that is as fast as
//! possible, and leaves everything rare to `step`. It never calls a function: V8 keeps
//! nothing in registers over a call, and then the whole loop would be slower.
//!
//! It does not keep decoded instructions for the next time, because that gains nothing. A
//! test had all numbers of a program ready before it ran, and was not even 1 % faster in
//! V8: decoding happens while the CPU waits for the registers, which are in memory.

mod arithmetic;
pub mod atomics;
mod jumps;
mod loads;
pub mod system;
pub mod vector;
pub mod word;

use crate::Cpu;
use crate::decode::bits;
use arithmetic::*;
use guest::{Exit, LOWEST, SHARED, memory};
use jumps::*;
use loads::*;
use vector::{Part, Vector};

/// Runs until a jump was taken, or until something else has to happen.
#[inline]
pub fn run(cpu: &mut Cpu) -> Exit {
    loop {
        match common(cpu) {
            Stop::Forward => return Exit::Lookup,
            // Every loop has a jump to a lower address, so that is where a thread looks
            // whether somebody wants it.
            Stop::Back if memory::flag(&cpu.control) => return Exit::Interrupt,
            Stop::Back => return Exit::Lookup,
            Stop::Rare => {
                let next = cpu.control.pc.wrapping_add(4);
                let exit = step(cpu);
                if exit != Exit::Lookup || cpu.control.pc != next {
                    return exit;
                }
            }
        }
    }
}

/// Can the fast loop run code from here? The address has to be in the process's own memory,
/// and a multiple of 4. The rotation turns any other address into a number that is too
/// large, so one comparison is enough.
#[inline(always)]
fn is_simple(pc: u64) -> bool {
    let distance = pc.wrapping_sub(LOWEST as u64);
    distance.rotate_right(2) < (SHARED - LOWEST) as u64 / 4
}

/// Why [`common`] has stopped. `pc` is where to go on.
enum Stop {
    /// It jumped to a higher address.
    Forward,
    /// It jumped to the same or a lower address.
    Back,
    /// An instruction is next that only [`step`] knows, or that does not exist.
    Rare,
}

/// Makes the table and the two dispatchers. Each line has a pattern for the upper 11 bits,
/// and what to do. That is one of:
///
/// - `run f`: always works.
/// - `try f`: returns false if the instruction does not exist after all, or if it is too
///   rare for the fast loop. `FAST` says which one is running.
/// - `jump f`: returns [`Next`].
/// - `rare f`: like `try`, but the fast loop does not even contain it.
/// - `apart f`: like `try`, but `step` has it in a function of its own.
/// - `exit f`: returns `Lookup` to go on, or the reason to stop. Also not in the fast loop.
macro_rules! instructions {
    ($cpu:ident, $i:ident, $pc:ident;
     $($name:ident $($pattern:literal)|+ $kind:ident $body:expr;)*) => {
        /// The number of each line. They are constants and not an `enum`, because the
        /// compiler would use that no other numbers exist, and jump in a slower way.
        #[allow(non_upper_case_globals)]
        mod operation {
            #[repr(u16)]
            enum Line { $($name,)* Undefined }
            $(pub const $name: u16 = Line::$name as u16;)*
            pub const Undefined: u16 = Line::Undefined as u16;
        }

        static OPERATIONS: [u16; 2048] = {
            let patterns = [$($((pattern($pattern), operation::$name)),+),*];
            let mut table = [operation::Undefined; 2048];
            let mut i = 0;
            while i < patterns.len() {
                let ((fixed, value), operation) = patterns[i];
                let mut upper = 0;
                while upper < 2048 {
                    if upper & fixed == value {
                        assert!(table[upper] == operation::Undefined, "Two patterns fit.");
                        table[upper] = operation;
                    }
                    upper += 1;
                }
                i += 1;
            }
            table
        };

        /// Runs the one instruction at `pc`. `Lookup` means that it is done.
        pub fn step(cpu: &mut Cpu) -> Exit {
            let pc = cpu.control.pc;
            if !pc.is_multiple_of(4) || !memory::may_run(pc) {
                return Exit::Undefined;
            }
            let i = memory::read(&cpu.control, pc);
            execute(cpu, i)
        }

        /// Runs any instruction as if it were at `pc`.
        #[inline(never)]
        pub fn execute($cpu: &mut Cpu, $i: u32) -> Exit {
            const FAST: bool = false;
            let $pc = $cpu.control.pc;
            match OPERATIONS[($i >> 21) as usize] {
                $(operation::$name => instructions!(@step $kind $cpu, $i, $pc, $body),)*
                _ => return Exit::Undefined,
            }
            $cpu.control.pc = $pc.wrapping_add(4);
            Exit::Lookup
        }

        /// Runs until a jump was taken, or until there is something that only `step` knows.
        #[inline(never)]
        fn common($cpu: &mut Cpu) -> Stop {
            const FAST: bool = true;
            let mut $pc = $cpu.control.pc;
            if !is_simple($pc) || !memory::may_run($pc) {
                return Stop::Rare;
            }
            loop {
                let $i: u32 = memory::read_own($pc);
                // An access to a bad address traps in the middle of the instruction.
                $cpu.control.pc = $pc;
                match OPERATIONS[($i >> 21) as usize] {
                    $(operation::$name => instructions!(@common $kind $cpu, $i, $pc, $body),)*
                    _ => return Stop::Rare,
                }
                $pc = $pc.wrapping_add(4);
            }
        }
    };

    (@step run $cpu:ident, $i:ident, $pc:ident, $body:expr) => { $body };
    (@step try $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        if !$body {
            return Exit::Undefined;
        }
    };
    (@step rare $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        instructions!(@step try $cpu, $i, $pc, $body)
    };
    (@step apart $cpu:ident, $i:ident, $pc:ident, $body:expr) => {{
        #[inline(never)]
        fn apart($cpu: &mut Cpu, $i: u32) -> bool {
            const FAST: bool = false;
            $body
        }
        // Binaryen moves functions with one caller into it. But it does not follow a pointer
        // through memory. Together, they are too large for V8. See `vector::common`.
        let apart: fn(&mut Cpu, u32) -> bool = core::hint::black_box(apart);
        if !apart($cpu, $i) {
            return Exit::Undefined;
        }
    }};
    (@step jump $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        match $body {
            Next::On => {}
            Next::To(target) => {
                $cpu.control.pc = target;
                return Exit::Lookup;
            }
            Next::Undefined => return Exit::Undefined,
        }
    };
    (@step exit $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        match $body {
            Exit::Lookup => {}
            exit => {
                if matches!(exit, Exit::Call | Exit::CodeChanged) {
                    $cpu.control.pc = $pc.wrapping_add(4);
                }
                return exit;
            }
        }
    };

    (@common run $cpu:ident, $i:ident, $pc:ident, $body:expr) => { $body };
    (@common try $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        if !$body {
            return Stop::Rare;
        }
    };
    (@common apart $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        instructions!(@common try $cpu, $i, $pc, $body)
    };
    (@common jump $cpu:ident, $i:ident, $pc:ident, $body:expr) => {
        match $body {
            Next::On => {}
            Next::To(target) => {
                $cpu.control.pc = target;
                return if target <= $pc { Stop::Back } else { Stop::Forward };
            }
            Next::Undefined => return Stop::Rare,
        }
    };
    (@common $rare:ident $cpu:ident, $i:ident, $pc:ident, $body:expr) => { return Stop::Rare };
}

/// Reads a pattern of 11 bits. Returns which bits are fixed, and their values.
const fn pattern(text: &str) -> (usize, usize) {
    let text = text.as_bytes();
    let (mut fixed, mut value, mut length) = (0, 0, 0);
    let mut i = 0;
    while i < text.len() {
        if text[i] != b' ' {
            fixed = fixed << 1 | (text[i] != b'x') as usize;
            value = value << 1 | (text[i] == b'1') as usize;
            length += 1;
        }
        i += 1;
    }
    assert!(length == 11);
    (fixed, value)
}

/// `ldr x0, [x1, x2]`, and the atomic instructions in the same place.
#[inline(always)]
fn indexed_or_atomic<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    match bits(i, 11, 10) {
        0b10 => indexed::<T, KIND, FAST>(cpu, i),
        0b00 if !FAST => atomics::change(cpu, i),
        _ => false,
    }
}

/// `ldr q0, [x1, x2]`. There is nothing else in the same place.
#[inline(always)]
fn indexed_only<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    bits(i, 11, 10) == 0b10 && indexed::<T, KIND, FAST>(cpu, i)
}

instructions! { cpu, i, pc;
    // --- Calculate with a constant
    Add32Constant    "0 0 0 100010 0 x" run  add_immediate::<u32, false, false, 0>(cpu, i);
    Add32High        "0 0 0 100010 1 x" run  add_immediate::<u32, false, false, 12>(cpu, i);
    Adds32Constant   "0 0 1 100010 0 x" run  add_immediate::<u32, false, true, 0>(cpu, i);
    Adds32High       "0 0 1 100010 1 x" run  add_immediate::<u32, false, true, 12>(cpu, i);
    Sub32Constant    "0 1 0 100010 0 x" run  add_immediate::<u32, true, false, 0>(cpu, i);
    Sub32High        "0 1 0 100010 1 x" run  add_immediate::<u32, true, false, 12>(cpu, i);
    Subs32Constant   "0 1 1 100010 0 x" run  add_immediate::<u32, true, true, 0>(cpu, i);
    Subs32High       "0 1 1 100010 1 x" run  add_immediate::<u32, true, true, 12>(cpu, i);
    Add64Constant    "1 0 0 100010 0 x" run  add_immediate::<u64, false, false, 0>(cpu, i);
    Add64High        "1 0 0 100010 1 x" run  add_immediate::<u64, false, false, 12>(cpu, i);
    Adds64Constant   "1 0 1 100010 0 x" run  add_immediate::<u64, false, true, 0>(cpu, i);
    Adds64High       "1 0 1 100010 1 x" run  add_immediate::<u64, false, true, 12>(cpu, i);
    Sub64Constant    "1 1 0 100010 0 x" run  add_immediate::<u64, true, false, 0>(cpu, i);
    Sub64High        "1 1 0 100010 1 x" run  add_immediate::<u64, true, false, 12>(cpu, i);
    Subs64Constant   "1 1 1 100010 0 x" run  add_immediate::<u64, true, true, 0>(cpu, i);
    Subs64High       "1 1 1 100010 1 x" run  add_immediate::<u64, true, true, 12>(cpu, i);
    And32Constant    "0 00 100100 0 x"  try  logical_immediate::<u32, AND>(cpu, i);
    Orr32Constant    "0 01 100100 0 x"  try  logical_immediate::<u32, OR>(cpu, i);
    Eor32Constant    "0 10 100100 0 x"  try  logical_immediate::<u32, XOR>(cpu, i);
    Ands32Constant   "0 11 100100 0 x"  try  logical_immediate::<u32, ANDS>(cpu, i);
    And64Constant    "1 00 100100 x x"  try  logical_immediate::<u64, AND>(cpu, i);
    Orr64Constant    "1 01 100100 x x"  try  logical_immediate::<u64, OR>(cpu, i);
    Eor64Constant    "1 10 100100 x x"  try  logical_immediate::<u64, XOR>(cpu, i);
    Ands64Constant   "1 11 100100 x x"  try  logical_immediate::<u64, ANDS>(cpu, i);
    Movn32           "0 00 100101 0x"   run  move_wide::<u32, true>(cpu, i);
    Movz32           "0 10 100101 0x"   run  move_wide::<u32, false>(cpu, i);
    Movk32           "0 11 100101 0x"   run  move_keep::<u32>(cpu, i);
    Movn64           "1 00 100101 xx"   run  move_wide::<u64, true>(cpu, i);
    Movz64           "1 10 100101 xx"   run  move_wide::<u64, false>(cpu, i);
    Movk64           "1 11 100101 xx"   run  move_keep::<u64>(cpu, i);
    Sbfm32           "0 00 100110 0 0"  try  bit_field::<u32, true>(cpu, i);
    Bfm32            "0 01 100110 0 0"  try  bit_field_insert::<u32>(cpu, i);
    Ubfm32           "0 10 100110 0 0"  try  bit_field::<u32, false>(cpu, i);
    Sbfm64           "1 00 100110 1 x"  try  bit_field::<u64, true>(cpu, i);
    Bfm64            "1 01 100110 1 x"  try  bit_field_insert::<u64>(cpu, i);
    Ubfm64           "1 10 100110 1 x"  try  bit_field::<u64, false>(cpu, i);
    Extr32           "0 00 100111 0 0"  try  extract::<u32>(cpu, i);
    Extr64           "1 00 100111 1 0"  try  extract::<u64>(cpu, i);
    Adr              "0 xx 10000 xxx"   run  address::<false>(cpu, i, pc);
    Adrp             "1 xx 10000 xxx"   run  address::<true>(cpu, i, pc);

    // --- Calculate with registers. The first line of each pair is for a shift to the left
    And32            "0 00 01010 00 0"  try  logical::<u32, AND, false, true>(cpu, i);
    And32Other       "0 00 01010 01 0" | "0 00 01010 1x 0"
                                        try  logical::<u32, AND, false, false>(cpu, i);
    Orr32            "0 01 01010 00 0"  try  logical::<u32, OR, false, true>(cpu, i);
    Orr32Other       "0 01 01010 01 0" | "0 01 01010 1x 0"
                                        try  logical::<u32, OR, false, false>(cpu, i);
    Eor32            "0 10 01010 00 0"  try  logical::<u32, XOR, false, true>(cpu, i);
    Eor32Other       "0 10 01010 01 0" | "0 10 01010 1x 0"
                                        try  logical::<u32, XOR, false, false>(cpu, i);
    Ands32           "0 11 01010 00 0"  try  logical::<u32, ANDS, false, true>(cpu, i);
    Ands32Other      "0 11 01010 01 0" | "0 11 01010 1x 0"
                                        try  logical::<u32, ANDS, false, false>(cpu, i);
    Bic32            "0 00 01010 00 1"  try  logical::<u32, AND, true, true>(cpu, i);
    Bic32Other       "0 00 01010 01 1" | "0 00 01010 1x 1"
                                        try  logical::<u32, AND, true, false>(cpu, i);
    Orn32            "0 01 01010 00 1"  try  logical::<u32, OR, true, true>(cpu, i);
    Orn32Other       "0 01 01010 01 1" | "0 01 01010 1x 1"
                                        try  logical::<u32, OR, true, false>(cpu, i);
    Eon32            "0 10 01010 00 1"  try  logical::<u32, XOR, true, true>(cpu, i);
    Eon32Other       "0 10 01010 01 1" | "0 10 01010 1x 1"
                                        try  logical::<u32, XOR, true, false>(cpu, i);
    Bics32           "0 11 01010 00 1"  try  logical::<u32, ANDS, true, true>(cpu, i);
    Bics32Other      "0 11 01010 01 1" | "0 11 01010 1x 1"
                                        try  logical::<u32, ANDS, true, false>(cpu, i);
    And64            "1 00 01010 00 0"  try  logical::<u64, AND, false, true>(cpu, i);
    And64Other       "1 00 01010 01 0" | "1 00 01010 1x 0"
                                        try  logical::<u64, AND, false, false>(cpu, i);
    Orr64            "1 01 01010 00 0"  try  logical::<u64, OR, false, true>(cpu, i);
    Orr64Other       "1 01 01010 01 0" | "1 01 01010 1x 0"
                                        try  logical::<u64, OR, false, false>(cpu, i);
    Eor64            "1 10 01010 00 0"  try  logical::<u64, XOR, false, true>(cpu, i);
    Eor64Other       "1 10 01010 01 0" | "1 10 01010 1x 0"
                                        try  logical::<u64, XOR, false, false>(cpu, i);
    Ands64           "1 11 01010 00 0"  try  logical::<u64, ANDS, false, true>(cpu, i);
    Ands64Other      "1 11 01010 01 0" | "1 11 01010 1x 0"
                                        try  logical::<u64, ANDS, false, false>(cpu, i);
    Bic64            "1 00 01010 00 1"  try  logical::<u64, AND, true, true>(cpu, i);
    Bic64Other       "1 00 01010 01 1" | "1 00 01010 1x 1"
                                        try  logical::<u64, AND, true, false>(cpu, i);
    Orn64            "1 01 01010 00 1"  try  logical::<u64, OR, true, true>(cpu, i);
    Orn64Other       "1 01 01010 01 1" | "1 01 01010 1x 1"
                                        try  logical::<u64, OR, true, false>(cpu, i);
    Eon64            "1 10 01010 00 1"  try  logical::<u64, XOR, true, true>(cpu, i);
    Eon64Other       "1 10 01010 01 1" | "1 10 01010 1x 1"
                                        try  logical::<u64, XOR, true, false>(cpu, i);
    Bics64           "1 11 01010 00 1"  try  logical::<u64, ANDS, true, true>(cpu, i);
    Bics64Other      "1 11 01010 01 1" | "1 11 01010 1x 1"
                                        try  logical::<u64, ANDS, true, false>(cpu, i);
    Add32            "0 0 0 01011 00 0" try  add_shifted::<u32, false, false, true>(cpu, i);
    Add32Other       "0 0 0 01011 01 0" | "0 0 0 01011 10 0"
                                        try  add_shifted::<u32, false, false, false>(cpu, i);
    Adds32           "0 0 1 01011 00 0" try  add_shifted::<u32, false, true, true>(cpu, i);
    Adds32Other      "0 0 1 01011 01 0" | "0 0 1 01011 10 0"
                                        try  add_shifted::<u32, false, true, false>(cpu, i);
    Sub32            "0 1 0 01011 00 0" try  add_shifted::<u32, true, false, true>(cpu, i);
    Sub32Other       "0 1 0 01011 01 0" | "0 1 0 01011 10 0"
                                        try  add_shifted::<u32, true, false, false>(cpu, i);
    Subs32           "0 1 1 01011 00 0" try  add_shifted::<u32, true, true, true>(cpu, i);
    Subs32Other      "0 1 1 01011 01 0" | "0 1 1 01011 10 0"
                                        try  add_shifted::<u32, true, true, false>(cpu, i);
    Add64            "1 0 0 01011 00 0" try  add_shifted::<u64, false, false, true>(cpu, i);
    Add64Other       "1 0 0 01011 01 0" | "1 0 0 01011 10 0"
                                        try  add_shifted::<u64, false, false, false>(cpu, i);
    Adds64           "1 0 1 01011 00 0" try  add_shifted::<u64, false, true, true>(cpu, i);
    Adds64Other      "1 0 1 01011 01 0" | "1 0 1 01011 10 0"
                                        try  add_shifted::<u64, false, true, false>(cpu, i);
    Sub64            "1 1 0 01011 00 0" try  add_shifted::<u64, true, false, true>(cpu, i);
    Sub64Other       "1 1 0 01011 01 0" | "1 1 0 01011 10 0"
                                        try  add_shifted::<u64, true, false, false>(cpu, i);
    Subs64           "1 1 1 01011 00 0" try  add_shifted::<u64, true, true, true>(cpu, i);
    Subs64Other      "1 1 1 01011 01 0" | "1 1 1 01011 10 0"
                                        try  add_shifted::<u64, true, true, false>(cpu, i);
    Add32Extended    "0 0 0 01011 00 1" try  add_extended::<u32, false, false>(cpu, i);
    Adds32Extended   "0 0 1 01011 00 1" try  add_extended::<u32, false, true>(cpu, i);
    Sub32Extended    "0 1 0 01011 00 1" try  add_extended::<u32, true, false>(cpu, i);
    Subs32Extended   "0 1 1 01011 00 1" try  add_extended::<u32, true, true>(cpu, i);
    Add64Extended    "1 0 0 01011 00 1" try  add_extended::<u64, false, false>(cpu, i);
    Adds64Extended   "1 0 1 01011 00 1" try  add_extended::<u64, false, true>(cpu, i);
    Sub64Extended    "1 1 0 01011 00 1" try  add_extended::<u64, true, false>(cpu, i);
    Subs64Extended   "1 1 1 01011 00 1" try  add_extended::<u64, true, true>(cpu, i);
    Adc32            "0 0 0 11010000"   try  add_with_carry::<u32, false, false>(cpu, i);
    Adcs32           "0 0 1 11010000"   try  add_with_carry::<u32, false, true>(cpu, i);
    Sbc32            "0 1 0 11010000"   try  add_with_carry::<u32, true, false>(cpu, i);
    Sbcs32           "0 1 1 11010000"   try  add_with_carry::<u32, true, true>(cpu, i);
    Adc64            "1 0 0 11010000"   try  add_with_carry::<u64, false, false>(cpu, i);
    Adcs64           "1 0 1 11010000"   try  add_with_carry::<u64, false, true>(cpu, i);
    Sbc64            "1 1 0 11010000"   try  add_with_carry::<u64, true, false>(cpu, i);
    Sbcs64           "1 1 1 11010000"   try  add_with_carry::<u64, true, true>(cpu, i);
    Ccmn32           "0 0 1 11010010"   try  compare_if::<u32, false>(cpu, i);
    Ccmp32           "0 1 1 11010010"   try  compare_if::<u32, true>(cpu, i);
    Csel32           "0 0 0 11010100"   try  select::<u32, false>(cpu, i);
    Csinv32          "0 1 0 11010100"   try  select::<u32, true>(cpu, i);
    TwoSources32     "0 0 0 11010110"   try  two_sources::<u32, FAST>(cpu, i);
    OneSource32      "0 1 0 11010110"   try  one_source::<u32>(cpu, i);
    Madd32           "0 00 11011 000"   run  multiply::<u32>(cpu, i);
    Ccmn64           "1 0 1 11010010"   try  compare_if::<u64, false>(cpu, i);
    Ccmp64           "1 1 1 11010010"   try  compare_if::<u64, true>(cpu, i);
    Csel64           "1 0 0 11010100"   try  select::<u64, false>(cpu, i);
    Csinv64          "1 1 0 11010100"   try  select::<u64, true>(cpu, i);
    TwoSources64     "1 0 0 11010110"   try  two_sources::<u64, FAST>(cpu, i);
    OneSource64      "1 1 0 11010110"   try  one_source::<u64>(cpu, i);
    Madd64           "1 00 11011 000"   run  multiply::<u64>(cpu, i);
    Smaddl           "1 00 11011 001"   run  multiply_long::<true>(cpu, i);
    Smulh            "1 00 11011 010"   try  multiply_high::<true>(cpu, i);
    Umaddl           "1 00 11011 101"   run  multiply_long::<false>(cpu, i);
    Umulh            "1 00 11011 110"   try  multiply_high::<false>(cpu, i);

    // --- Jump
    B                "0 00101 xxxxx"    jump branch(i, pc);
    Bl               "1 00101 xxxxx"    jump call(cpu, i, pc);
    BIf              "0101010 0 xxx"    jump branch_if(cpu, i, pc);
    Cbz32            "0 011010 0 xxx"   jump branch_if_zero::<u32, false>(cpu, i, pc);
    Cbnz32           "0 011010 1 xxx"   jump branch_if_zero::<u32, true>(cpu, i, pc);
    Cbz64            "1 011010 0 xxx"   jump branch_if_zero::<u64, false>(cpu, i, pc);
    Cbnz64           "1 011010 1 xxx"   jump branch_if_zero::<u64, true>(cpu, i, pc);
    Tbz              "x 011011 0 xxx"   jump branch_if_bit::<true>(cpu, i, pc);
    Tbnz             "x 011011 1 xxx"   jump branch_if_bit::<false>(cpu, i, pc);
    Br               "1101011 0000"     jump branch_register::<JUMP>(cpu, i, pc);
    Blr              "1101011 0001"     jump branch_register::<CALL>(cpu, i, pc);
    Ret              "1101011 0010"     jump branch_register::<RETURN>(cpu, i, pc);

    // --- Load and store: with an offset in units of the access
    Str8             "00 111 0 01 00 x" try  unsigned::<u8, STORE, FAST>(cpu, i);
    Ldr8             "00 111 0 01 01 x" try  unsigned::<u8, LOAD, FAST>(cpu, i);
    Ldrs8            "00 111 0 01 10 x" try  unsigned::<u8, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs8To32        "00 111 0 01 11 x" try  unsigned::<u8, LOAD_SIGNED_32, FAST>(cpu, i);
    Str16            "01 111 0 01 00 x" try  unsigned::<u16, STORE, FAST>(cpu, i);
    Ldr16            "01 111 0 01 01 x" try  unsigned::<u16, LOAD, FAST>(cpu, i);
    Ldrs16           "01 111 0 01 10 x" try  unsigned::<u16, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs16To32       "01 111 0 01 11 x" try  unsigned::<u16, LOAD_SIGNED_32, FAST>(cpu, i);
    Str32            "10 111 0 01 00 x" try  unsigned::<u32, STORE, FAST>(cpu, i);
    Ldr32            "10 111 0 01 01 x" try  unsigned::<u32, LOAD, FAST>(cpu, i);
    Ldrs32           "10 111 0 01 10 x" try  unsigned::<u32, LOAD_SIGNED, FAST>(cpu, i);
    Str64            "11 111 0 01 00 x" try  unsigned::<u64, STORE, FAST>(cpu, i);
    Ldr64            "11 111 0 01 01 x" try  unsigned::<u64, LOAD, FAST>(cpu, i);
    Prfm             "11 111 0 01 10 x" try  unsigned::<u64, PREFETCH, FAST>(cpu, i);

    // --- Load and store: with an offset in bytes
    Str8Signed       "00 111 0 00 00 0" try  signed::<u8, STORE, FAST>(cpu, i);
    Ldr8Signed       "00 111 0 00 01 0" try  signed::<u8, LOAD, FAST>(cpu, i);
    Ldrs8Signed      "00 111 0 00 10 0" try  signed::<u8, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs8To32Signed  "00 111 0 00 11 0" try  signed::<u8, LOAD_SIGNED_32, FAST>(cpu, i);
    Str16Signed      "01 111 0 00 00 0" try  signed::<u16, STORE, FAST>(cpu, i);
    Ldr16Signed      "01 111 0 00 01 0" try  signed::<u16, LOAD, FAST>(cpu, i);
    Ldrs16Signed     "01 111 0 00 10 0" try  signed::<u16, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs16To32Signed "01 111 0 00 11 0" try  signed::<u16, LOAD_SIGNED_32, FAST>(cpu, i);
    Str32Signed      "10 111 0 00 00 0" try  signed::<u32, STORE, FAST>(cpu, i);
    Ldr32Signed      "10 111 0 00 01 0" try  signed::<u32, LOAD, FAST>(cpu, i);
    Ldrs32Signed     "10 111 0 00 10 0" try  signed::<u32, LOAD_SIGNED, FAST>(cpu, i);
    Str64Signed      "11 111 0 00 00 0" try  signed::<u64, STORE, FAST>(cpu, i);
    Ldr64Signed      "11 111 0 00 01 0" try  signed::<u64, LOAD, FAST>(cpu, i);
    PrfmSigned       "11 111 0 00 10 0" try  signed::<u64, PREFETCH, FAST>(cpu, i);

    // --- Load and store: with an index
    Str8Indexed      "00 111 0 00 00 1" try  indexed_or_atomic::<u8, STORE, FAST>(cpu, i);
    Ldr8Indexed      "00 111 0 00 01 1" try  indexed_or_atomic::<u8, LOAD, FAST>(cpu, i);
    Ldrs8Indexed     "00 111 0 00 10 1" try  indexed_or_atomic::<u8, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs8To32Indexed "00 111 0 00 11 1" try  indexed_or_atomic::<u8, LOAD_SIGNED_32, FAST>(cpu, i);
    Str16Indexed     "01 111 0 00 00 1" try  indexed_or_atomic::<u16, STORE, FAST>(cpu, i);
    Ldr16Indexed     "01 111 0 00 01 1" try  indexed_or_atomic::<u16, LOAD, FAST>(cpu, i);
    Ldrs16Indexed    "01 111 0 00 10 1" try  indexed_or_atomic::<u16, LOAD_SIGNED, FAST>(cpu, i);
    Ldrs16To32Indexed "01 111 0 00 11 1"
                                        try  indexed_or_atomic::<u16, LOAD_SIGNED_32, FAST>(cpu, i);
    Str32Indexed     "10 111 0 00 00 1" try  indexed_or_atomic::<u32, STORE, FAST>(cpu, i);
    Ldr32Indexed     "10 111 0 00 01 1" try  indexed_or_atomic::<u32, LOAD, FAST>(cpu, i);
    Ldrs32Indexed    "10 111 0 00 10 1" try  indexed_or_atomic::<u32, LOAD_SIGNED, FAST>(cpu, i);
    Str64Indexed     "11 111 0 00 00 1" try  indexed_or_atomic::<u64, STORE, FAST>(cpu, i);
    Ldr64Indexed     "11 111 0 00 01 1" try  indexed_or_atomic::<u64, LOAD, FAST>(cpu, i);
    PrfmIndexed      "11 111 0 00 10 1" try  indexed_or_atomic::<u64, PREFETCH, FAST>(cpu, i);
    OnlyAtomic       "1x 111 0 00 11 1" rare bits(i, 11, 10) == 0 && atomics::change(cpu, i);

    // --- Load and store: relative to `pc`
    Ldr32Literal     "00 011 0 00 xxx"  try  literal::<u32, LOAD, FAST>(cpu, i, pc);
    Ldr64Literal     "01 011 0 00 xxx"  try  literal::<u64, LOAD, FAST>(cpu, i, pc);
    Ldrs32Literal    "10 011 0 00 xxx"  try  literal::<u32, LOAD_SIGNED, FAST>(cpu, i, pc);
    PrfmLiteral      "11 011 0 00 xxx"  run  ();

    // --- Load and store: two registers
    Stp32            "00 101 00 00 0 x" | "00 101 00 10 0 x"
                                        try  pair::<u32, STORE, false, true, FAST>(cpu, i);
    Stp32After       "00 101 00 01 0 x" try  pair::<u32, STORE, true, false, FAST>(cpu, i);
    Stp32Before      "00 101 00 11 0 x" try  pair::<u32, STORE, true, true, FAST>(cpu, i);
    Ldp32            "00 101 00 00 1 x" | "00 101 00 10 1 x"
                                        try  pair::<u32, LOAD, false, true, FAST>(cpu, i);
    Ldp32After       "00 101 00 01 1 x" try  pair::<u32, LOAD, true, false, FAST>(cpu, i);
    Ldp32Before      "00 101 00 11 1 x" try  pair::<u32, LOAD, true, true, FAST>(cpu, i);
    Stp64            "10 101 00 00 0 x" | "10 101 00 10 0 x"
                                        try  pair::<u64, STORE, false, true, FAST>(cpu, i);
    Stp64After       "10 101 00 01 0 x" try  pair::<u64, STORE, true, false, FAST>(cpu, i);
    Stp64Before      "10 101 00 11 0 x" try  pair::<u64, STORE, true, true, FAST>(cpu, i);
    Ldp64            "10 101 00 00 1 x" | "10 101 00 10 1 x"
                                        try  pair::<u64, LOAD, false, true, FAST>(cpu, i);
    Ldp64After       "10 101 00 01 1 x" try  pair::<u64, LOAD, true, false, FAST>(cpu, i);
    Ldp64Before      "10 101 00 11 1 x" try  pair::<u64, LOAD, true, true, FAST>(cpu, i);
    Ldpsw            "01 101 00 10 1 x" try  pair::<u32, LOAD_SIGNED, false, true, FAST>(cpu, i);
    LdpswAfter       "01 101 00 01 1 x" try  pair::<u32, LOAD_SIGNED, true, false, FAST>(cpu, i);
    LdpswBefore      "01 101 00 11 1 x" try  pair::<u32, LOAD_SIGNED, true, true, FAST>(cpu, i);

    // --- Load and store: exclusive, ordered and atomic
    Stxr             "xx 001000 0 0 0"  rare atomics::store_exclusive(cpu, i);
    Ldxr             "xx 001000 0 1 0"  rare atomics::load_exclusive(cpu, i);
    Stxp             "1x 001000 0 0 1"  rare atomics::store_exclusive_pair(cpu, i);
    Ldxp             "1x 001000 0 1 1"  rare atomics::load_exclusive_pair(cpu, i);
    Casp             "0x 001000 0 x 1"  rare atomics::compare_and_swap_pair(cpu, i);
    Stlr             "xx 001000 1 0 0"  rare atomics::store_ordered(cpu, i);
    Ldar             "xx 001000 1 1 0"  rare atomics::load_ordered(cpu, i);
    Cas              "xx 001000 1 x 1"  rare atomics::compare_and_swap(cpu, i);

    // --- The system
    Exception        "11010100 xxx"     exit exception(cpu, i);
    System           "1101010100 x"     exit system::execute(cpu, i);

    // --- Floating point and SIMD: load and store
    StrV8            "00 111 1 01 00 x" try  unsigned::<Part<u8>, STORE, FAST>(cpu, i);
    LdrV8            "00 111 1 01 01 x" try  unsigned::<Part<u8>, LOAD, FAST>(cpu, i);
    StrV16           "01 111 1 01 00 x" try  unsigned::<Part<u16>, STORE, FAST>(cpu, i);
    LdrV16           "01 111 1 01 01 x" try  unsigned::<Part<u16>, LOAD, FAST>(cpu, i);
    StrV32           "10 111 1 01 00 x" try  unsigned::<Part<u32>, STORE, FAST>(cpu, i);
    LdrV32           "10 111 1 01 01 x" try  unsigned::<Part<u32>, LOAD, FAST>(cpu, i);
    StrV64           "11 111 1 01 00 x" try  unsigned::<Part<u64>, STORE, FAST>(cpu, i);
    LdrV64           "11 111 1 01 01 x" try  unsigned::<Part<u64>, LOAD, FAST>(cpu, i);
    StrV128          "00 111 1 01 10 x" try  unsigned::<Part<Vector>, STORE, FAST>(cpu, i);
    LdrV128          "00 111 1 01 11 x" try  unsigned::<Part<Vector>, LOAD, FAST>(cpu, i);
    StrV8Signed      "00 111 1 00 00 0" try  signed::<Part<u8>, STORE, FAST>(cpu, i);
    LdrV8Signed      "00 111 1 00 01 0" try  signed::<Part<u8>, LOAD, FAST>(cpu, i);
    StrV16Signed     "01 111 1 00 00 0" try  signed::<Part<u16>, STORE, FAST>(cpu, i);
    LdrV16Signed     "01 111 1 00 01 0" try  signed::<Part<u16>, LOAD, FAST>(cpu, i);
    StrV32Signed     "10 111 1 00 00 0" try  signed::<Part<u32>, STORE, FAST>(cpu, i);
    LdrV32Signed     "10 111 1 00 01 0" try  signed::<Part<u32>, LOAD, FAST>(cpu, i);
    StrV64Signed     "11 111 1 00 00 0" try  signed::<Part<u64>, STORE, FAST>(cpu, i);
    LdrV64Signed     "11 111 1 00 01 0" try  signed::<Part<u64>, LOAD, FAST>(cpu, i);
    StrV128Signed    "00 111 1 00 10 0" try  signed::<Part<Vector>, STORE, FAST>(cpu, i);
    LdrV128Signed    "00 111 1 00 11 0" try  signed::<Part<Vector>, LOAD, FAST>(cpu, i);
    StrV8Indexed     "00 111 1 00 00 1" try  indexed_only::<Part<u8>, STORE, FAST>(cpu, i);
    LdrV8Indexed     "00 111 1 00 01 1" try  indexed_only::<Part<u8>, LOAD, FAST>(cpu, i);
    StrV16Indexed    "01 111 1 00 00 1" try  indexed_only::<Part<u16>, STORE, FAST>(cpu, i);
    LdrV16Indexed    "01 111 1 00 01 1" try  indexed_only::<Part<u16>, LOAD, FAST>(cpu, i);
    StrV32Indexed    "10 111 1 00 00 1" try  indexed_only::<Part<u32>, STORE, FAST>(cpu, i);
    LdrV32Indexed    "10 111 1 00 01 1" try  indexed_only::<Part<u32>, LOAD, FAST>(cpu, i);
    StrV64Indexed    "11 111 1 00 00 1" try  indexed_only::<Part<u64>, STORE, FAST>(cpu, i);
    LdrV64Indexed    "11 111 1 00 01 1" try  indexed_only::<Part<u64>, LOAD, FAST>(cpu, i);
    StrV128Indexed   "00 111 1 00 10 1" try  indexed_only::<Part<Vector>, STORE, FAST>(cpu, i);
    LdrV128Indexed   "00 111 1 00 11 1" try  indexed_only::<Part<Vector>, LOAD, FAST>(cpu, i);
    LdrV32Literal    "00 011 1 00 xxx" try  literal::<Part<u32>, LOAD, FAST>(cpu, i, pc);
    LdrV64Literal    "01 011 1 00 xxx" try  literal::<Part<u64>, LOAD, FAST>(cpu, i, pc);
    LdrV128Literal   "10 011 1 00 xxx" try  literal::<Part<Vector>, LOAD, FAST>(cpu, i, pc);
    StpV32           "00 101 10 00 0 x" | "00 101 10 10 0 x"
                                        try  pair::<Part<u32>, STORE, false, true, FAST>(cpu, i);
    StpV32After      "00 101 10 01 0 x" try  pair::<Part<u32>, STORE, true, false, FAST>(cpu, i);
    StpV32Before     "00 101 10 11 0 x" try  pair::<Part<u32>, STORE, true, true, FAST>(cpu, i);
    LdpV32           "00 101 10 00 1 x" | "00 101 10 10 1 x"
                                        try  pair::<Part<u32>, LOAD, false, true, FAST>(cpu, i);
    LdpV32After      "00 101 10 01 1 x" try  pair::<Part<u32>, LOAD, true, false, FAST>(cpu, i);
    LdpV32Before     "00 101 10 11 1 x" try  pair::<Part<u32>, LOAD, true, true, FAST>(cpu, i);
    StpV64           "01 101 10 00 0 x" | "01 101 10 10 0 x"
                                        try  pair::<Part<u64>, STORE, false, true, FAST>(cpu, i);
    StpV64After      "01 101 10 01 0 x" try  pair::<Part<u64>, STORE, true, false, FAST>(cpu, i);
    StpV64Before     "01 101 10 11 0 x" try  pair::<Part<u64>, STORE, true, true, FAST>(cpu, i);
    LdpV64           "01 101 10 00 1 x" | "01 101 10 10 1 x"
                                        try  pair::<Part<u64>, LOAD, false, true, FAST>(cpu, i);
    LdpV64After      "01 101 10 01 1 x" try  pair::<Part<u64>, LOAD, true, false, FAST>(cpu, i);
    LdpV64Before     "01 101 10 11 1 x" try  pair::<Part<u64>, LOAD, true, true, FAST>(cpu, i);
    StpV128          "10 101 10 00 0 x" | "10 101 10 10 0 x"
                                        try  pair::<Part<Vector>, STORE, false, true, FAST>(cpu, i);
    StpV128After     "10 101 10 01 0 x" try  pair::<Part<Vector>, STORE, true, false, FAST>(cpu, i);
    StpV128Before    "10 101 10 11 0 x" try  pair::<Part<Vector>, STORE, true, true, FAST>(cpu, i);
    LdpV128          "10 101 10 00 1 x" | "10 101 10 10 1 x"
                                        try  pair::<Part<Vector>, LOAD, false, true, FAST>(cpu, i);
    LdpV128After     "10 101 10 01 1 x" try  pair::<Part<Vector>, LOAD, true, false, FAST>(cpu, i);
    LdpV128Before    "10 101 10 11 1 x" try  pair::<Part<Vector>, LOAD, true, true, FAST>(cpu, i);
    Structures       "0x 001100 x x 0"  try  vector::structures::<FAST>(cpu, i);
    OneLane          "0x 001101 x x x"  rare vector::one_lane(cpu, i);

    // --- Floating point and SIMD: calculate with single numbers
    Numbers32        "000 11110 00 1"    apart vector::scalar::numbers::<u32, FAST>(cpu, i);
    Integers64To32   "100 11110 00 1"    apart vector::scalar::with_general::<u32, FAST>(cpu, i);
    Fixed32          "x00 11110 00 0"    rare vector::scalar::convert_fixed::<u32>(cpu, i);
    Fmadd32          "000 11111 00 0"
                                        apart vector::scalar::three_sources::<u32, false, FAST>(cpu, i);
    Fnmadd32         "000 11111 00 1"
                                        apart vector::scalar::three_sources::<u32, true, FAST>(cpu, i);
    Numbers64        "000 11110 01 1"    apart vector::scalar::numbers::<u64, FAST>(cpu, i);
    Integers64To64   "100 11110 01 1"    apart vector::scalar::with_general::<u64, FAST>(cpu, i);
    Fixed64          "x00 11110 01 0"    rare vector::scalar::convert_fixed::<u64>(cpu, i);
    Fmadd64          "000 11111 01 0"
                                        apart vector::scalar::three_sources::<u64, false, FAST>(cpu, i);
    Fnmadd64         "000 11111 01 1"
                                        apart vector::scalar::three_sources::<u64, true, FAST>(cpu, i);
    FromHalf         "000 11110 11 1"    rare vector::scalar::from_half(cpu, i);
    MoveUpperHalf    "100 11110 10 1"    try   vector::scalar::move_upper_half(cpu, i);

    // --- Floating point and SIMD: calculate with lanes, and with only the lowest one
    Lanes8           "0x 0 01110 00 1"   apart vector::lanes::<false, false, 0, FAST>(cpu, i);
    Lanes16          "0x 0 01110 01 1"   apart vector::lanes::<false, false, 1, FAST>(cpu, i);
    Lanes32          "0x 0 01110 10 1"   apart vector::lanes::<false, false, 2, FAST>(cpu, i);
    Lanes64          "0x 0 01110 11 1"   apart vector::lanes::<false, false, 3, FAST>(cpu, i);
    LanesU8          "0x 1 01110 00 1"   apart vector::lanes::<false, true, 0, FAST>(cpu, i);
    LanesU16         "0x 1 01110 01 1"   apart vector::lanes::<false, true, 1, FAST>(cpu, i);
    LanesU32         "0x 1 01110 10 1"   apart vector::lanes::<false, true, 2, FAST>(cpu, i);
    LanesU64         "0x 1 01110 11 1"   apart vector::lanes::<false, true, 3, FAST>(cpu, i);
    Moves8           "0x 0 01110 00 0"   apart vector::moves::<false, 0, FAST>(cpu, i);
    Moves16          "0x 0 01110 01 0"   apart vector::moves::<false, 1, FAST>(cpu, i);
    Moves32          "0x 0 01110 10 0"   apart vector::moves::<false, 2, FAST>(cpu, i);
    Moves64          "0x 0 01110 11 0"   apart vector::moves::<false, 3, FAST>(cpu, i);
    MovesU8          "0x 1 01110 00 0"   apart vector::moves::<true, 0, FAST>(cpu, i);
    MovesU16         "0x 1 01110 01 0"   apart vector::moves::<true, 1, FAST>(cpu, i);
    MovesU32         "0x 1 01110 10 0"   apart vector::moves::<true, 2, FAST>(cpu, i);
    MovesU64         "0x 1 01110 11 0"   apart vector::moves::<true, 3, FAST>(cpu, i);
    Constants        "0x 0 01111 0 00"   apart vector::constants::<false, false, FAST>(cpu, i);
    Shifts           "0x 0 01111 0 01"   apart vector::shifts::<false, false, FAST>(cpu, i);
    ShiftsOrLane     "0x 0 01111 0 1x"
                                        apart vector::shifts_or_by_lane::<false, false, FAST>(cpu, i);
    ByLane32         "0x 0 01111 1 0x"   apart vector::by_lane::<false, false, 2, FAST>(cpu, i);
    ByLane64         "0x 0 01111 1 1x"   apart vector::by_lane::<false, false, 3, FAST>(cpu, i);
    ConstantsU       "0x 1 01111 0 00"   apart vector::constants::<false, true, FAST>(cpu, i);
    ShiftsU          "0x 1 01111 0 01"   apart vector::shifts::<false, true, FAST>(cpu, i);
    ShiftsOrLaneU    "0x 1 01111 0 1x"
                                        apart vector::shifts_or_by_lane::<false, true, FAST>(cpu, i);
    ByLaneU32        "0x 1 01111 1 0x"   apart vector::by_lane::<false, true, 2, FAST>(cpu, i);
    ByLaneU64        "0x 1 01111 1 1x"   apart vector::by_lane::<false, true, 3, FAST>(cpu, i);
    SingleLanes8     "01 0 11110 00 1"   apart vector::lanes::<true, false, 0, FAST>(cpu, i);
    SingleLanes16    "01 0 11110 01 1"   apart vector::lanes::<true, false, 1, FAST>(cpu, i);
    SingleLanes32    "01 0 11110 10 1"   apart vector::lanes::<true, false, 2, FAST>(cpu, i);
    SingleLanes64    "01 0 11110 11 1"   apart vector::lanes::<true, false, 3, FAST>(cpu, i);
    SingleLanesU8    "01 1 11110 00 1"   apart vector::lanes::<true, true, 0, FAST>(cpu, i);
    SingleLanesU16   "01 1 11110 01 1"   apart vector::lanes::<true, true, 1, FAST>(cpu, i);
    SingleLanesU32   "01 1 11110 10 1"   apart vector::lanes::<true, true, 2, FAST>(cpu, i);
    SingleLanesU64   "01 1 11110 11 1"   apart vector::lanes::<true, true, 3, FAST>(cpu, i);
    SingleMoves      "01 x 11110 xx 0"   apart vector::moves_single::<FAST>(cpu, i);
    SingleConstants  "01 0 11111 0 00"   apart vector::constants::<true, false, FAST>(cpu, i);
    SingleShifts     "01 0 11111 0 01"   apart vector::shifts::<true, false, FAST>(cpu, i);
    SingleShiftsOrLane "01 0 11111 0 1x"
                                        apart vector::shifts_or_by_lane::<true, false, FAST>(cpu, i);
    SingleByLane32   "01 0 11111 1 0x"   apart vector::by_lane::<true, false, 2, FAST>(cpu, i);
    SingleByLane64   "01 0 11111 1 1x"   apart vector::by_lane::<true, false, 3, FAST>(cpu, i);
    SingleConstantsU "01 1 11111 0 00"   apart vector::constants::<true, true, FAST>(cpu, i);
    SingleShiftsU    "01 1 11111 0 01"   apart vector::shifts::<true, true, FAST>(cpu, i);
    SingleShiftsOrLaneU "01 1 11111 0 1x"
                                        apart vector::shifts_or_by_lane::<true, true, FAST>(cpu, i);
    SingleByLaneU32  "01 1 11111 1 0x"   apart vector::by_lane::<true, true, 2, FAST>(cpu, i);
    SingleByLaneU64  "01 1 11111 1 1x"   apart vector::by_lane::<true, true, 3, FAST>(cpu, i);
}
