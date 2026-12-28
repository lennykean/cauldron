//! Floating point and SIMD, for random programs.

use super::{DATA_SIZE, INDEX, Kind, LOWEST, SP, Writer};
use arm64::{Cpu, interpret};
use guest::Exit;

impl Writer {
    pub(super) fn vector(&mut self) {
        match self.below(64) {
            // msr fpcr, x: rounds in another way, and usually soon as before again: msr fpcr, xzr
            0 => {
                let value = match self.kind {
                    Kind::Wild => self.source(),
                    // Real CPUs have more bits, for example to stop when something is inexact.
                    Kind::Ending => {
                        let bits = self.bits(32) & FPCR_BITS;
                        self.constant(17, bits);
                        17
                    }
                };
                self.write(0xD51B_4400 | value);
                if !self.one_in(8) {
                    (0..self.below(3)).for_each(|_| self.calculation());
                    self.write(0xD51B_441F);
                }
            }
            // msr fpsr, x
            1 => {
                let value = self.target_or_zero();
                self.write(0xD51B_4420 | value);
            }
            2..=9 => self.vector_with_constant(),
            10..=12 => self.vector_and_change(),
            13..=15 => self.vector_with_index(),
            16..=19 => self.vector_pair(),
            20..=22 => self.structures(),
            23 => self.vector_literal(),
            _ => self.calculation(),
        }
    }

    /// Any calculation that the CPU knows. Most of them use the first 8 registers, so that they
    /// use each other's results.
    fn calculation(&mut self) {
        loop {
            let (fixed, value) =
                CALCULATIONS[self.random.below(CALCULATIONS.len() as u64) as usize];
            let mut i = self.bits(32) & !fixed | value;
            if !self.one_in(4) {
                i &= !(0b11000 << 5 | 0b11000);
            }
            // Try it with values that no calculation has as its result.
            let marks = core::array::from_fn(|register| 0x0123_4567_89AB_CD00 + register as u64);
            let mut cpu = Cpu { x: marks, ..Cpu::default() };
            if interpret::execute(&mut cpu, i) == Exit::Lookup
                && (0..32).all(|r| cpu.x[r] == marks[r] || self.is_target(r as u32))
            {
                return self.write(i);
            }
        }
    }

    /// The size of an access to a vector register, as a shift, and its bits in an instruction.
    fn vector_access(&mut self) -> (u32, u32) {
        let (scale, is_load) = (self.below(5), self.bits(1));
        (scale, (scale & 3) << 30 | 1 << 26 | (scale >> 2) << 23 | is_load << 22)
    }

    fn vector_register(&mut self) -> u32 {
        if self.one_in(4) { self.bits(5) } else { self.bits(3) }
    }

    fn vector_with_constant(&mut self) {
        let (scale, kind) = self.vector_access();
        // Every distance has to end in the data.
        let mut offset =
            if self.one_in(8) { self.bits(if scale == 4 { 11 } else { 12 }) } else { self.bits(4) };
        let (mut base, t) = (self.base(), self.vector_register());
        if self.kind == Kind::Ending && self.one_in(3) {
            // The first 64 bytes on the stack are for this.
            (base, offset) = (SP, offset & (63 >> scale));
        }
        self.write(0x3900_0000 | kind | offset << 10 | base << 5 | t);
    }

    /// Without a scale, and with a change of the base register.
    fn vector_and_change(&mut self) {
        let (_, kind) = self.vector_access();
        let base = self.base();
        let mode = [0, 1, 3][self.below(3) as usize];
        if mode != 0 {
            self.set_address(base);
        }
        let (offset, t) = (self.bits(9), self.vector_register());
        self.write(0x3800_0000 | kind | offset << 12 | mode << 10 | base << 5 | t);
    }

    fn vector_with_index(&mut self) {
        let (scale, kind) = self.vector_access();
        let value = self.source();
        // and x24, value, #0x7ff
        self.write(0x9240_2800 | value << 5 | INDEX);
        let option = [2, 3, 6, 7][self.below(4) as usize];
        let (is_scaled, base, t) = (self.bits(1), self.base(), self.vector_register());
        let mode = INDEX << 16 | option << 13 | is_scaled << 12 | 1 << 11;
        debug_assert!(0x7FF << scale < DATA_SIZE);
        self.write(0x3820_0000 | kind | mode | base << 5 | t);
    }

    fn vector_pair(&mut self) {
        let (size, mode, is_load) = (self.below(3), self.bits(2), self.bits(1));
        let base = self.base();
        if mode & 1 != 0 {
            self.set_address(base);
        }
        let first = self.vector_register();
        let mut second = self.vector_register();
        if first == second {
            second = first ^ 1;
        }
        let fields = self.bits(7) << 15 | second << 10 | base << 5 | first;
        self.write(0x2C00_0000 | size << 30 | mode << 23 | is_load << 22 | fields);
    }

    /// LD1 to LD4, ST1 to ST4, for whole registers and for one lane.
    fn structures(&mut self) {
        loop {
            let base = self.base();
            let is_single = self.bits(1);
            // The base register moves by the size of the access, or by a register.
            let mode = self.below(3);
            let index = if self.one_in(2) { 31 } else { INDEX };
            let change = if mode == 0 { 0 } else { 1 << 23 | index << 16 };
            // The Q, L and R bits, and the fields for the kind and the lane.
            let i = 0x0C00_0000 | is_single << 24 | change | base << 5 | self.vector_register();
            let i = i | self.bits(1) << 30 | self.bits(2) << 21 | self.bits(6) << 10;
            if is_single == 0 && i >> 21 & 1 != 0 {
                continue;
            }
            // Try it with the program's data, which gets its contents later.
            let mut cpu = Cpu::default();
            cpu.x[base as usize] = self.data_address() + LOWEST;
            if interpret::execute(&mut cpu, i) != Exit::Lookup {
                continue;
            }
            if mode != 0 {
                self.set_address(base);
                let value = self.source();
                self.write(0x9240_2800 | value << 5 | INDEX);
            }
            return self.write(i);
        }
    }

    fn vector_literal(&mut self) {
        let distance = 1 + self.below(self.code.len() as u64 + 1) as i32;
        let distance = distance.wrapping_neg() as u32 & 0x7_FFFF;
        let instruction = 0x1C00_0000 | self.below(3) << 30 | distance << 5;
        let t = self.vector_register();
        self.write(instruction | t);
    }
}

/// What a program can change in FPCR: how numbers are rounded, and what happens to tiny
/// numbers and NaNs. The interpreter keeps the same bits.
const FPCR_BITS: u32 = 0x07C8_0000;

/// All groups of calculations with vector registers. Those that programs use most are here more
/// than once.
const CALCULATIONS: [(u32, u32); 32] = {
    let texts = [
        // Numbers: with two operands, three, and one
        "0 00 11110 0x 1 xxxxx xxxx 10 xxxxx xxxxx",
        "0 00 11110 0x 1 xxxxx xxxx 10 xxxxx xxxxx",
        "0 00 11111 0x x xxxxx x xxxxx xxxxx xxxxx",
        "0 00 11110 xx 1 xxxxxx 10000 xxxxx xxxxx",
        // compared, chosen, constant, and as integers
        "0 00 11110 0x 1 xxxxx 001000 xxxxx xx000",
        "0 00 11110 0x 1 xxxxx xxxx 01 xxxxx x xxxx",
        "0 00 11110 0x 1 xxxxx xxxx 11 xxxxx xxxxx",
        "0 00 11110 0x 1 xxxxxxxx 100 00000 xxxxx",
        "x 00 11110 xx 1 xx xxx 000000 xxxxx xxxxx",
        "x 00 11110 xx 1 xx 11x 000000 xxxxx xxxxx",
        "x 00 11110 0x 0 xx xxx xxxxxx xxxxx xxxxx",
        // Three registers of the same kind
        "0 x x 01110 xx 1 xxxxx xxxxx 1 xxxxx xxxxx",
        "0 x x 01110 xx 1 xxxxx xxxxx 1 xxxxx xxxxx",
        "0 x x 01110 xx 1 xxxxx 0011x 1 xxxxx xxxxx",
        "0 x x 01110 xx 1 xxxxx 11xxx 1 xxxxx xxxxx",
        "0 x x 01110 xx 0 xxxxx 1xxxx 1 xxxxx xxxxx",
        // Lanes that become longer or shorter
        "0 x x 01110 xx 1 xxxxx xxxx 00 xxxxx xxxxx",
        "0 x x 01110 xx 1 xxxxx xxxx 00 xxxxx xxxxx",
        // One register, and all lanes of one
        "0 x x 01110 xx 1 0000 xxxxx 10 xxxxx xxxxx",
        "0 x x 01110 xx 1 0000 xxxxx 10 xxxxx xxxxx",
        "0 x x 01110 xx 1 1000 xxxxx 10 xxxxx xxxxx",
        // Lanes that move: DUP, INS, ZIP and so on, EXT, TBL
        "0 x x 01110 000 xxxxx 0 xxxx 1 xxxxx xxxxx",
        "0 x x 01110 000 xxxxx 0 xxxx 1 xxxxx xxxxx",
        "0 x 0 01110 xx 0 xxxxx 0 xxx 10 xxxxx xxxxx",
        "0 x 1 01110 000 xxxxx 0 xxxx 0 xxxxx xxxxx",
        "0 x 0 01110 000 xxxxx 0 xx x 00 xxxxx xxxxx",
        // Shifts and constants
        "0 x x 01111 0 xxxxxxx xxxxx 1 xxxxx xxxxx",
        "0 x x 01111 0 xxxxxxx xxxxx 1 xxxxx xxxxx",
        "0 x x 01111 00000 xxx xxxx 01 xxxxx xxxxx",
        // One lane of the last register
        "0 x x 01111 xx x xxxxx xxxx x 0 xxxxx xxxxx",
        // Everything for a single lane
        "01 x 1111x xxxxxxx xxxxxx x xxxxx xxxxx",
        "01 x 1111x xx 1 xxxxx xxxxx x xxxxx xxxxx",
    ];
    let mut patterns = [(0, 0); 32];
    let mut i = 0;
    while i < texts.len() {
        patterns[i] = pattern(texts[i]);
        i += 1;
    }
    patterns
};

/// Reads a pattern of 32 bits. Returns which bits are fixed, and their values.
const fn pattern(text: &str) -> (u32, u32) {
    let text = text.as_bytes();
    let (mut fixed, mut value, mut length) = (0u32, 0u32, 0);
    let mut i = 0;
    while i < text.len() {
        if text[i] != b' ' {
            fixed = fixed << 1 | (text[i] != b'x') as u32;
            value = value << 1 | (text[i] == b'1') as u32;
            length += 1;
        }
        i += 1;
    }
    assert!(length == 32);
    (fixed, value)
}
