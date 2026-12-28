//! The instructions of random programs, one at a time.
//!
//! Where the manual allows several results, a program that ends does without the instruction:
//! the interpreter has chosen one of them, and a real CPU another one.

use super::wild::HALF_INDEX;
use super::{ALIGNED, INDEX, Kind, SP, Writer};
use arm64::decode::logical_immediate;

impl Writer {
    pub(super) fn some_instructions(&mut self) {
        let count = 1 + self.below(6);
        for _ in 0..count {
            let at = self.code.len();
            self.instruction();
            self.note_plain(at);
        }
    }

    /// Writes one instruction, sometimes with others that prepare something for it.
    pub(super) fn instruction(&mut self) {
        if self.below(40) < self.vectors {
            return self.vector();
        }
        match self.below(40) {
            // An address can go wrong long before somebody uses it.
            _ if self.has_faults && self.one_in(40) => {
                let register = 26 + self.below(3);
                self.spoil(register);
            }
            _ if self.one_in(60) => self.there_and_back(),
            0..=2 => self.add_constant(),
            3 | 4 => self.logic_constant(),
            5 | 6 => self.move_wide(),
            7 | 8 => self.bit_field(),
            9 => self.extract(),
            10 => self.address_of_code(),
            11 | 12 => self.logic_shifted(),
            13 | 14 => self.add_shifted(),
            15 => self.add_extended(),
            16 => self.with_carry(),
            17 | 18 => self.compare_if(),
            19 | 20 => self.select(),
            21 => self.multiply(),
            22 => self.two_sources(),
            23 => self.one_source(),
            24..=27 => self.access_with_constant(),
            28 => self.access_unscaled(),
            29 | 30 => self.access_and_change(),
            31 | 32 => self.access_with_index(),
            33 | 34 => self.access_pair(),
            35 => self.literal(),
            36 | 37 if self.has_atomics => self.atomic(),
            38 => self.system(),
            _ => self.set_flags(),
        }
    }

    /// Fields that many instructions have.
    fn dnm(&mut self) -> u32 {
        self.target_or_zero() | self.source() << 5 | self.source() << 16
    }

    fn add_constant(&mut self) {
        let (kind, shift) = (self.bits(3), self.one_in(6) as u32);
        // Without flags, the target 31 is the stack pointer.
        let d = if kind & 1 != 0 { self.target_or_zero() } else { self.target() };
        let constant = if self.one_in(2) { self.bits(4) } else { self.bits(12) };
        let n = self.source();
        self.write(0x1100_0000 | kind << 29 | shift << 22 | constant << 10 | n << 5 | d);
    }

    fn logic_constant(&mut self) {
        loop {
            let (wide, kind) = (self.bits(1), self.bits(2));
            let (n, rotate, size) = (self.bits(1), self.bits(6), self.bits(6));
            if logical_immediate(n, rotate, size, wide != 0).is_some() {
                let d = if kind == 3 { self.target_or_zero() } else { self.target() };
                let fields = n << 22 | rotate << 16 | size << 10 | self.source() << 5 | d;
                return self.write(0x1200_0000 | wide << 31 | kind << 29 | fields);
            }
        }
    }

    fn move_wide(&mut self) {
        let wide = self.bits(1);
        let kind = [0, 2, 3, 3][self.below(4) as usize];
        let place = self.below(if wide != 0 { 4 } else { 2 });
        let constant = self.random.value() as u32 & 0xFFFF;
        let d = self.target_or_zero();
        self.write(0x1280_0000 | wide << 31 | kind << 29 | place << 21 | constant << 5 | d);
    }

    fn bit_field(&mut self) {
        let (wide, kind) = (self.bits(1), self.below(3));
        let width = 32 << wide;
        let (rotate, last) = match self.below(4) {
            // Shifts and conversions, as compilers use them.
            0 => (self.below(width), width as u32 - 1),
            1 => (0, [7, 15, 31][self.below(3) as usize]),
            _ => (self.below(width), self.below(width)),
        };
        let fields = rotate << 16 | last << 10 | self.source() << 5 | self.target_or_zero();
        self.write(0x1300_0000 | wide << 31 | kind << 29 | wide << 22 | fields);
    }

    fn extract(&mut self) {
        let wide = self.bits(1);
        let (lowest, n) = (self.below(32 << wide), self.source());
        let m = if self.one_in(2) { n } else { self.source() };
        let fields = m << 16 | lowest << 10 | n << 5 | self.target_or_zero();
        self.write(0x1380_0000 | wide << 31 | wide << 22 | fields);
    }

    fn address_of_code(&mut self) {
        let instruction = 0x1000_0000 | self.bits(1) << 31 | self.bits(2) << 29;
        let instruction = instruction | self.bits(19) << 5 | self.target_or_zero();
        self.write(instruction);
    }

    /// How far the last operand is shifted.
    fn count(&mut self, wide: u32) -> u32 {
        if self.one_in(2) { 0 } else { self.below(32 << wide) << 10 }
    }

    fn logic_shifted(&mut self) {
        let wide = self.bits(1);
        let count = self.count(wide);
        let kinds = self.bits(2) << 29 | self.bits(3) << 21;
        let instruction = 0x0A00_0000 | wide << 31 | kinds | count | self.dnm();
        self.write(instruction);
    }

    fn add_shifted(&mut self) {
        let wide = self.bits(1);
        let count = self.count(wide);
        let kinds = self.bits(2) << 29 | self.below(3) << 22;
        let instruction = 0x0B00_0000 | wide << 31 | kinds | count | self.dnm();
        self.write(instruction);
    }

    fn add_extended(&mut self) {
        let kind = self.bits(3);
        let d = if kind & 1 != 0 { self.target_or_zero() } else { self.target() };
        let fields = self.source() << 16 | self.bits(3) << 13 | self.below(5) << 10;
        let n = self.source();
        self.write(0x0B20_0000 | kind << 29 | fields | n << 5 | d);
    }

    fn with_carry(&mut self) {
        let instruction = 0x1A00_0000 | self.bits(3) << 29 | self.dnm();
        self.write(instruction);
    }

    fn compare_if(&mut self) {
        // The last operand is a register or a small number.
        let fields = self.source() << 16 | self.bits(4) << 12 | self.bits(1) << 11;
        let instruction = 0x3A40_0000 | self.bits(2) << 30 | fields | self.source() << 5;
        let flags = self.bits(4);
        self.write(instruction | flags);
    }

    fn select(&mut self) {
        let kinds = self.bits(2) << 30 | self.bits(1) << 10;
        let mut fields = self.dnm();
        if self.one_in(3) {
            // `cset`
            fields |= 31 << 5 | 31 << 16;
        }
        let instruction = 0x1A80_0000 | kinds | self.bits(4) << 12 | fields;
        self.write(instruction);
    }

    fn multiply(&mut self) {
        let a = if self.one_in(2) { 31 } else { self.source() };
        let fields = a << 10 | self.bits(1) << 15 | self.dnm();
        let instruction = match self.below(5) {
            0..=2 => 0x1B00_0000 | self.bits(1) << 31,
            3 => 0x9B20_0000 | self.bits(1) << 23,
            _ => return self.multiply_high(),
        };
        self.write(instruction | fields);
    }

    fn multiply_high(&mut self) {
        let instruction = 0x9B40_7C00 | self.bits(1) << 23 | self.dnm();
        self.write(instruction);
    }

    /// Divisions, shifts, and sometimes a checksum.
    fn two_sources(&mut self) {
        let wide = self.bits(1);
        let kind = match self.below(8) {
            0..=2 => 0b10 | self.bits(1),
            7 => 0b010000 | self.bits(1) << 2 | if wide != 0 { 3 } else { self.below(3) },
            _ => 0b1000 | self.bits(2),
        };
        let instruction = 0x1AC0_0000 | wide << 31 | kind << 10 | self.dnm();
        self.write(instruction);
    }

    fn one_source(&mut self) {
        let wide = self.bits(1);
        let kind = [0, 1, 2, 2 + wide, 4, 4, 5][self.below(7) as usize];
        let mut n = self.source();
        if self.one_in(3) {
            // `ctz`
            n = self.target();
            self.write(0x5AC0_0000 | wide << 31 | n << 5 | n);
        }
        let d = self.target_or_zero();
        self.write(0x5AC0_0000 | wide << 31 | kind << 10 | n << 5 | d);
    }

    /// `cmp`, `cmn`, `tst`, or anything else that sets the flags.
    pub(super) fn set_flags(&mut self) {
        let d = if self.one_in(2) { 31 } else { self.target() };
        let (kind, n) = (self.bits(2) << 30 | 1 << 29, self.source() << 5);
        let instruction = match self.below(4) {
            0 => 0x1100_0000 | self.bits(3) << 10,
            1 => 0x0B00_0000 | self.source() << 16,
            2 => 0x6A00_0000 | self.source() << 16,
            _ => 0x1100_0000 | self.bits(12) << 10,
        };
        self.write(instruction | kind | n | d);
    }

    // --- Memory ------------------------------------------------------------------------------------

    /// One of the registers that always have an address.
    pub(super) fn base(&mut self) -> u32 {
        // In a program that ends, `sp` is for the stack.
        if self.kind == Kind::Wild && self.one_in(4) { SP } else { self.general_base() }
    }

    /// The same for instructions where 31 is not the stack pointer but zero.
    pub(super) fn general_base(&mut self) -> u32 {
        let register = 26 + self.below(3);
        if self.one_in(16) {
            self.set_address_from_another(register);
        } else if self.has_faults && self.one_in(24) {
            self.spoil(register);
        }
        register
    }

    /// Writes an address to a register that is near one in another register, or comes from memory.
    /// Something else can be there by now.
    fn set_address_from_another(&mut self, register: u32) {
        let other = 26 + self.below(3);
        let distance = self.bits(6) << 10;
        let (kind, place) = match self.kind {
            Kind::Wild => (self.below(4), distance),
            // Without a distance: a loop would add it again and again, until the address is no
            // longer in the data. And only the first 64 bytes on the stack are for anything.
            Kind::Ending => (2 + self.below(2), distance & 7 << 10),
        };
        match kind {
            // add register, other, #distance
            0 => self.write(0x9100_0000 | distance | other << 5 | register),
            // sub register, other, #distance
            1 => self.write(0xD100_0000 | distance | other << 5 | register),
            // mov register, other
            2 => self.write(0xAA00_03E0 | other << 16 | register),
            // str other, [sp, #place]; ldr register, [sp, #place]
            _ => {
                self.write(0xF900_0000 | place | SP << 5 | other);
                if self.one_in(2) {
                    self.logic_shifted();
                }
                self.write(0xF940_0000 | place | SP << 5 | register);
            }
        }
    }

    /// Makes an address wrong, often only if something is true. Or it gets a tag in its highest
    /// byte, which the CPU ignores. A program that ends only does that.
    pub(super) fn spoil(&mut self, register: u32) {
        let kind = if self.kind == Kind::Wild { self.below(10) } else { 2 };
        let instruction = match kind {
            // mov register, #0 to #255
            0 => 0xD280_0000 | self.bits(8) << 5,
            // movk register, #..., lsl #32
            1 => 0xF2C0_0000 | (1 + self.bits(15)) << 5,
            // movk register, #0x..00, lsl #48
            2 | 3 => 0xF2E0_0000 | (1 + self.bits(7)) << 13,
            // sub register, register, #0x800 to #0x807, lsl #12: often, this is below 64 KB
            4 => 0xD160_0000 | self.bits(3) << 10 | register << 5,
            // csel register, register, xzr, condition
            _ => 0x9A9F_0000 | self.bits(4) << 12 | register << 5,
        };
        self.write(instruction | register);
    }

    /// Changes a register, uses it, and changes it back.
    fn there_and_back(&mut self) {
        let (register, distance) = (self.target(), (1 + self.bits(5)) << 10);
        let there = self.bits(1) << 30;
        // add register, register, #distance, or sub
        self.write(0x9100_0000 | there | distance | register << 5 | register);
        self.access_with_constant();
        self.write(0xD100_0000 ^ there | distance | register << 5 | register);
    }

    /// ldr t, [register]
    fn load_from(&mut self, register: u32) {
        let t = self.target();
        self.write(0xF940_0000 | register << 5 | t);
    }

    /// An access that moves on through the data, as in a loop over an array.
    fn walk(&mut self, register: u32) {
        let (t, distance) = (self.target(), 1 + self.below(15));
        match self.below(3) {
            // ldrb t, [register], #distance
            0 => self.write(0x3840_0400 | distance << 12 | register << 5 | t),
            // str t, [register, #distance]!
            1 => self.write(0xF800_0C00 | distance << 12 | register << 5 | t),
            // ldr t, [register]; add register, register, #distance
            _ => {
                self.load_from(register);
                self.write(0x9100_0000 | distance << 10 | register << 5 | register);
            }
        }
    }

    /// Some loops go through the data. This belongs in front of the loop, and returns the
    /// register for the other two functions.
    pub(super) fn begin_walk(&mut self) -> Option<u32> {
        let register = self.one_in(3).then(|| self.general_base())?;
        self.set_address(register);
        Some(register)
    }

    /// Where the loop begins.
    pub(super) fn look_at(&mut self, walker: Option<u32>) {
        if let Some(register) = walker.filter(|_| self.one_in(2)) {
            self.load_from(register);
        }
    }

    /// Where the loop ends.
    pub(super) fn move_on(&mut self, walker: Option<u32>) {
        if let Some(register) = walker {
            self.walk(register);
            if self.has_faults && self.one_in(3) {
                // The next round finds it.
                self.spoil(register);
            }
        }
    }

    /// Uses an address before and after a call, because the function may spoil it.
    pub(super) fn load_around(&mut self, call: fn(&mut Writer)) {
        let register = 26 + self.below(3);
        self.load_from(register);
        call(self);
        self.load_from(register);
    }

    /// Writes a new address to a register.
    pub(super) fn set_address(&mut self, register: u32) {
        let address = self.address();
        if register == SP {
            // Only `add` and logic can write to the stack pointer.
            self.set_address(28);
            return self.write(0x9100_0000 | 28 << 5 | SP);
        }
        // movz register, #..., and movk for the other parts
        for (part, instruction) in [0xD280_0000, 0xF2A0_0000, 0xF2C0_0000].into_iter().enumerate() {
            let bits = (address >> (16 * part)) as u32 & 0xFFFF;
            if part < 2 || bits != 0 {
                self.write(instruction | bits << 5 | register);
            }
        }
    }

    /// The size and the kind of an access: a store, or one of three loads.
    fn access(&mut self) -> (u32, u32) {
        loop {
            let (size, kind) = (self.bits(2), self.bits(2));
            // The rest is for the cache, or does not exist.
            if !(size == 3 && kind >= 2 || size == 2 && kind == 3) {
                return (size, kind);
            }
        }
    }

    /// Loads write to this register, and stores read it.
    fn moved(&mut self, is_store: bool) -> u32 {
        if is_store { self.source() } else { self.target_or_zero() }
    }

    fn access_with_constant(&mut self) {
        let (size, kind) = self.access();
        let mut offset = if self.one_in(8) { self.bits(12) } else { self.bits(5) };
        let (mut base, t) = (self.base(), self.moved(kind == 0));
        if self.kind == Kind::Ending && self.one_in(3) {
            // The first 64 bytes on the stack are for this.
            (base, offset) = (SP, offset & 7);
        }
        self.write(0x3900_0000 | size << 30 | kind << 22 | offset << 10 | base << 5 | t);
    }

    fn access_unscaled(&mut self) {
        let (size, kind) = self.access();
        let (offset, base, t) = (self.bits(9), self.base(), self.moved(kind == 0));
        self.write(0x3800_0000 | size << 30 | kind << 22 | offset << 12 | base << 5 | t);
    }

    fn access_and_change(&mut self) {
        let (size, kind) = self.access();
        let base = self.base();
        // Otherwise, a loop could move it out of the data.
        self.set_address(base);
        if self.one_in(2) {
            self.logic_shifted();
        }
        let (offset, is_before) = (self.bits(9), self.bits(1));
        let mut t = self.moved(kind == 0);
        if t == base && self.kind == Kind::Ending {
            // Nobody knows which address gets stored.
            t = self.target();
        }
        let mode = is_before << 11 | 1 << 10;
        self.write(0x3800_0000 | size << 30 | kind << 22 | offset << 12 | mode | base << 5 | t);
    }

    fn access_with_index(&mut self) {
        let (size, kind) = self.access();
        let value = self.source();
        let option = [2, 3, 6, 7][self.below(4) as usize];
        let is_half = option & 1 == 0;
        let index = if is_half && self.kind == Kind::Wild { HALF_INDEX } else { INDEX };
        // and index, value, #0xfff
        self.write(0x9240_2C00 | value << 5 | index);
        if is_half {
            // The upper half does not matter, so there is something in it:
            // orr index, index, value, lsl #32
            self.write(0xAA00_8000 | value << 16 | index << 5 | index);
        }
        let (mut base, t) = (self.base(), self.moved(kind == 0));
        let (mut index, is_scaled) = (index, self.bits(1));
        if option == 3 && is_scaled == 0 && base != SP && self.one_in(2) {
            // Nobody can see which of the two is the address.
            (base, index) = (index, base);
        }
        // Not with the zero register in place of an index.
        let mode = index << 16 | option << 13 | is_scaled << 12 | 1 << 11;
        self.write(0x3820_0000 | size << 30 | kind << 22 | mode | base << 5 | t);
    }

    fn access_pair(&mut self) {
        let size = self.below(3);
        // The one in the middle only loads.
        let is_load = size == 1 || self.one_in(2);
        let mode = if size == 1 { 1 + self.below(3) } else { self.bits(2) };
        let base = self.base();
        if mode & 1 != 0 {
            self.set_address(base);
        }
        let (mut first, mut second) = (self.moved(!is_load), self.moved(!is_load));
        if first == second || self.kind == Kind::Ending && (first == base || second == base) {
            (first, second) = self.two_targets();
        }
        let fields = self.bits(7) << 15 | second << 10 | base << 5 | first;
        self.write(0x2800_0000 | size << 30 | mode << 23 | (is_load as u32) << 22 | fields);
    }

    /// Loads something from the code itself.
    fn literal(&mut self) {
        let distance = self.below(self.code.len() as u64 + 1);
        let distance = (distance as i32).wrapping_neg() as u32 & 0x7_FFFF;
        let instruction = 0x1800_0000 | self.bits(2) << 30 | distance << 5;
        let t = self.target_or_zero();
        self.write(instruction | t);
    }

    fn atomic(&mut self) {
        // and x25, base, #~15
        let base = self.general_base();
        self.write(0x927C_EC00 | base << 5 | ALIGNED);
        let (size, order) = (self.bits(2) << 30, self.bits(2));
        let (n, t, s) = (ALIGNED << 5, self.target(), self.target());
        match self.below(6) {
            0 => self.write(0x08DF_FC00 | size | n | t),
            1 => self.write(0x089F_FC00 | size | n | t),
            2 => {
                // Sometimes, it finds what it expects.
                if self.one_in(2) {
                    self.write(0x08DF_FC00 | size | n | s);
                }
                let order = (order & 1) << 22 | (order >> 1) << 15;
                self.write(0x08A0_7C00 | size | order | s << 16 | n | t);
            }
            3 => {
                let change = [0, 1, 2, 3, 4, 5, 6, 7, 8][self.below(9) as usize] << 12;
                let t = self.target_or_zero();
                self.write(0x3820_0000 | size | order << 22 | s << 16 | change | n | t);
            }
            4 => self.exclusive_pair(),
            _ => {
                let order = (order & 1) << 15;
                self.write(0x085F_7C00 | size | order | n | t);
                if self.one_in(2) {
                    self.set_flags();
                }
                if self.one_in(8) {
                    // clrex
                    self.write(0xD503_3F5F);
                }
                let mut status = self.target();
                while status == t || status == s {
                    status = self.target();
                }
                self.write(0x0800_7C00 | size | order | status << 16 | n | s);
                if self.one_in(4) {
                    // It has to fail now.
                    self.write(0x0800_7C00 | size | order | status << 16 | n | s);
                }
            }
        }
    }

    /// Two registers at once. These have no rules.
    fn exclusive_pair(&mut self) {
        let wide = self.bits(1) << 30;
        // ldxp x1, x2, [x25]; stxp w3, x4, x5, [x25]
        self.write(0x887F_0000 | wide | 2 << 10 | ALIGNED << 5 | 1);
        self.write(0x8820_0000 | wide | 3 << 16 | 5 << 10 | ALIGNED << 5 | 4);
    }

    fn system(&mut self) {
        let t = self.target();
        let instruction = match self.below(12) {
            // `mrs` and `msr` for `nzcv` and `tpidr_el0`
            0 | 1 => 0xD53B_4200 | t,
            2 => 0xD51B_4200 | self.source(),
            3 => 0xD53B_D040 | t,
            4 => 0xD51B_D040 | t,
            // `dmb ish`, `isb`, `nop`
            5 => 0xD503_3BBF,
            6 => 0xD503_3FDF,
            7 => 0xD503_201F,
            // `cfinv`, `rmif`
            8 => 0xD500_401F,
            9 => 0xBA00_0400 | self.bits(6) << 15 | t << 5 | self.bits(4),
            // `dc zva`
            10 => 0xD50B_7420 | self.general_base(),
            _ => 0xD53B_00E0 | t,
        };
        self.write(instruction);
    }
}
