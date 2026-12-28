//! Takes instructions apart. For the interpreter and for the translator.
//!
//! Knows everything that an x86-64-v2 CPU can do in 64-bit mode, and nothing else: an
//! instruction that `cpuid` does not announce is undefined.

use crate::instruction::{
    Form, HIGH, Instruction, Operation, REPEAT, REPEAT_NOT_EQUAL, SHORT_ADDRESS,
};
use crate::state::{FS, GS, ZERO};
use Operation::*;

/// No instruction is longer.
pub const MAX_LENGTH: usize = 15;

// Sizes of operands.
const BYTE: u32 = 0;
const WORD: u32 = 1;
const DOUBLE: u32 = 2;
const QUAD: u32 = 3;
const VECTOR: u32 = 4;

/// Decodes the instruction that `bytes` begins with. `pc` is its address. `None` if it does
/// not exist.
pub fn decode(bytes: &[u8; 16], pc: u64) -> Option<Instruction> {
    let mut decoder = Decoder {
        bytes,
        at: 0,
        rex: 0,
        is_word: false,
        repeat: 0,
        segment: 0,
        is_short_address: false,
        is_locked: false,
        is_relative: false,
        operand_byte: 0,
        i: Instruction::new(Nop),
    };
    let opcode = decoder.prefixes()?;
    decoder.one_byte(opcode)?;
    decoder.finish(pc)
}

struct Decoder<'a> {
    bytes: &'a [u8; 16],
    /// How many bytes have been read.
    at: usize,
    /// The REX prefix, or 0.
    rex: u8,
    /// 66: operands of 2 bytes.
    is_word: bool,
    /// F2 or F3, whichever came last, or 0.
    repeat: u8,
    /// The number of the segment register, or 0.
    segment: u8,
    /// 67: addresses of 4 bytes.
    is_short_address: bool,
    is_locked: bool,
    /// The address is relative to the end of the instruction.
    is_relative: bool,
    /// The byte that says what the operands are.
    operand_byte: u8,
    i: Instruction,
}

impl Decoder<'_> {
    #[inline(always)]
    fn next(&mut self) -> u8 {
        // Behind the end comes nonsense. `finish` finds out.
        let byte = self.bytes[self.at & 15];
        self.at += 1;
        byte
    }

    fn next_word(&mut self) -> u32 {
        self.next() as u32 | (self.next() as u32) << 8
    }

    #[inline(always)]
    fn next_double(&mut self) -> u32 {
        if self.at <= 12 {
            let at = self.at;
            self.at += 4;
            return u32::from_le_bytes([
                self.bytes[at],
                self.bytes[at + 1],
                self.bytes[at + 2],
                self.bytes[at + 3],
            ]);
        }
        self.next_word() | self.next_word() << 16
    }

    /// One byte, extended with its sign.
    #[inline(always)]
    fn next_signed(&mut self) -> u32 {
        self.next() as i8 as u32
    }

    /// Reads the prefixes, and returns the opcode.
    #[inline(always)]
    fn prefixes(&mut self) -> Option<u8> {
        let mut byte = self.next();
        loop {
            match byte {
                0x40..=0x4F => {
                    self.rex = byte;
                    byte = self.next();
                    // REX only counts directly before the opcode.
                    let is_prefix = matches!(
                        byte,
                        0x26 | 0x2E | 0x36 | 0x3E | 0x64..=0x67 | 0xF0 | 0xF2 | 0xF3
                    );
                    if is_prefix {
                        self.rex = 0;
                    } else if byte & 0xF0 != 0x40 {
                        return Some(byte);
                    }
                    continue;
                }
                0x66 => self.is_word = true,
                0xF2 | 0xF3 => self.repeat = byte,
                0x64 => self.segment = FS,
                0x65 => self.segment = GS,
                // The other segments begin at 0.
                0x26 | 0x2E | 0x36 | 0x3E => {}
                0x67 => self.is_short_address = true,
                0xF0 => self.is_locked = true,
                _ => return Some(byte),
            }
            if self.at >= MAX_LENGTH {
                return None;
            }
            byte = self.next();
        }
    }

    /// The size of operands that a prefix can change.
    #[inline(always)]
    fn size(&self) -> u32 {
        if self.rex & 8 != 0 {
            QUAD
        } else if self.is_word {
            WORD
        } else {
            DOUBLE
        }
    }

    /// For instructions with 4 or 8 bytes, where 66 does not mean 2 bytes.
    #[inline(always)]
    fn wide_size(&self) -> u32 {
        if self.rex & 8 != 0 { QUAD } else { DOUBLE }
    }

    /// For instructions that always use 8 bytes, such as `push`.
    fn stack_size(&self) -> u32 {
        if self.is_word && self.rex & 8 == 0 { WORD } else { QUAD }
    }

    /// The number of a register of 1 byte.
    #[inline(always)]
    fn byte_register(&self, number: u8) -> u8 {
        if self.rex == 0 && number & !3 == 4 { HIGH - 4 + number } else { number }
    }

    /// Reads the byte with the operands, and the address if there is one. Returns the lower
    /// 3 bits of the register field. The other operand is in `base` if it is a register.
    #[inline(always)]
    fn operands(&mut self) -> u8 {
        let byte = self.next();
        self.operand_byte = byte;
        let (mode, field, number) = (byte >> 6, byte >> 3 & 7, byte & 7);
        self.i.reg = field | (self.rex & 4) << 1;
        if mode == 3 {
            self.i.base = number | (self.rex & 1) << 3;
            return field;
        }
        self.i.set_memory();
        let mut has_base = true;
        if number == 4 {
            let byte = self.next();
            let (index, base) = (byte >> 3 & 7 | (self.rex & 2) << 2, byte & 7);
            if index != 4 {
                self.i.index = index;
                self.i.scale = byte >> 6;
            }
            has_base = base != 5 || mode != 0;
            if has_base {
                self.i.base = base | (self.rex & 1) << 3;
            }
        } else if number == 5 && mode == 0 {
            has_base = false;
            self.is_relative = true;
        } else {
            self.i.base = number | (self.rex & 1) << 3;
        }
        self.i.disp = match mode {
            0 if has_base => 0,
            1 => self.next_signed(),
            _ => self.next_double(),
        };
        field
    }

    /// An instruction with a register and a register or memory operand.
    #[inline(always)]
    fn general(&mut self, operation: Operation, size: u32, form: Form) -> Option<()> {
        self.group(operation, size, form);
        if size == BYTE {
            self.i.reg = self.byte_register(self.i.reg);
        }
        Some(())
    }

    /// The same, but the register field belongs to the opcode. Returns it.
    #[inline(always)]
    fn group(&mut self, operation: Operation, size: u32, form: Form) -> u8 {
        let field = self.operands();
        self.set(operation, size, form);
        if size == BYTE && !self.i.is_memory() {
            self.i.base = self.byte_register(self.i.base);
        }
        field
    }

    #[inline(always)]
    fn set(&mut self, operation: Operation, size: u32, form: Form) {
        self.i.code = operation as u16;
        self.i.set_size(size);
        self.i.set_form(form);
    }

    /// An instruction whose only operand is the register in the lower bits of the opcode.
    #[inline(always)]
    fn in_opcode(&mut self, operation: Operation, size: u32, opcode: u8) -> Option<()> {
        self.set(operation, size, Form::RmReg);
        self.i.base = opcode & 7 | (self.rex & 1) << 3;
        Some(())
    }

    fn simple(&mut self, operation: Operation) -> Option<()> {
        self.simple_with(operation, self.size())
    }

    fn simple_with(&mut self, operation: Operation, size: u32) -> Option<()> {
        self.set(operation, size, Form::RmReg);
        Some(())
    }

    /// A constant as long as the operands, but at most 4 bytes.
    #[inline(always)]
    fn constant(&mut self, size: u32) {
        self.i.imm = match size {
            BYTE => self.next_signed(),
            WORD => self.next_word() as i16 as u32,
            _ => self.next_double(),
        };
    }

    fn jump(&mut self, operation: Operation, distance: u32) -> Option<()> {
        self.i.code = operation as u16;
        self.i.imm = distance;
        Some(())
    }

    #[inline(always)]
    fn one_byte(&mut self, opcode: u8) -> Option<()> {
        let size = if opcode & 1 == 0 { BYTE } else { self.size() };
        match opcode {
            0x0F => {
                let opcode = self.next();
                self.two_bytes(opcode)
            }
            0x00..=0x3F => {
                let operation = Add.plus(opcode >> 3);
                match opcode & 7 {
                    0 | 1 => self.general(operation, size, Form::RmReg),
                    2 | 3 => self.general(operation, size, Form::RegRm),
                    4 | 5 => {
                        self.set(operation, size, Form::RmImm);
                        self.i.base = 0;
                        self.constant(size);
                        Some(())
                    }
                    _ => None,
                }
            }
            0x50..=0x57 => self.in_opcode(Push, self.stack_size(), opcode),
            0x58..=0x5F => self.in_opcode(Pop, self.stack_size(), opcode),
            0x63 => self.general(MovsxDword, self.size(), Form::RegRm),
            0x68 | 0x6A => {
                self.set(PushConstant, self.stack_size(), Form::RmReg);
                self.constant(if opcode == 0x6A { BYTE } else { self.stack_size() });
                Some(())
            }
            0x69 | 0x6B => {
                self.general(Imul, self.size(), Form::RmImm)?;
                self.constant(if opcode == 0x6B { BYTE } else { self.size() });
                Some(())
            }
            0x6C..=0x6F => self.simple(Privileged),
            0x70..=0x7F => {
                self.i.reg = opcode & 15;
                let distance = self.next_signed();
                self.jump(Jcc, distance)
            }
            0x80 | 0x81 | 0x83 => {
                let size = if opcode == 0x80 { BYTE } else { self.size() };
                let field = self.group(Add, size, Form::RmImm);
                self.i.code += field as u16;
                self.constant(if opcode == 0x81 { size } else { BYTE });
                Some(())
            }
            0x84 | 0x85 => self.general(Test, size, Form::RmReg),
            0x86 | 0x87 => self.general(Xchg, size, Form::RmReg),
            0x88 | 0x89 => self.general(Mov, size, Form::RmReg),
            0x8A | 0x8B => self.general(Mov, size, Form::RegRm),
            0x8C => {
                self.general(MovFromSegment, self.size(), Form::RmReg)?;
                // To memory, it is always 2 bytes.
                if self.i.is_memory() {
                    self.i.set_size(WORD);
                }
                self.i.reg &= 7;
                (self.i.reg < 6).then_some(())
            }
            0x8D => {
                self.general(Lea, self.size(), Form::RegRm)?;
                self.i.is_memory().then_some(())
            }
            0x8E => {
                self.general(MovToSegment, WORD, Form::RegRm)?;
                self.i.reg &= 7;
                (self.i.reg < 6 && self.i.reg != 1).then_some(())
            }
            0x8F => (self.group(Pop, self.stack_size(), Form::RmReg) == 0).then_some(()),
            // `pause` is `rep nop`.
            0x90 if self.rex & 1 == 0 || self.repeat == 0xF3 => self.simple(Nop),
            0x90..=0x97 => self.in_opcode(Xchg, self.size(), opcode),
            0x98 => self.simple(ExtendA),
            0x99 => self.simple(ExtendDa),
            // `fwait` has nothing to wait for.
            0x9B => self.simple(Nop),
            0x9C => self.simple_with(PushFlags, self.stack_size()),
            0x9D => self.simple_with(PopFlags, self.stack_size()),
            0x9E => self.simple(Sahf),
            0x9F => self.simple(Lahf),
            0xA0..=0xA3 => {
                let low = self.next_double() as u64;
                let high = if self.is_short_address { 0 } else { self.next_double() as u64 };
                self.is_short_address = false;
                self.i.set_memory();
                self.i.set_fixed_address(low | high << 32);
                let form = if opcode < 0xA2 { Form::RegRm } else { Form::RmReg };
                self.set(Mov, size, form);
                Some(())
            }
            0xA4..=0xA7 | 0xAA..=0xAF => {
                let operation = match opcode >> 1 {
                    0x52 => Movs,
                    0x53 => Cmps,
                    0x55 => Stos,
                    0x56 => Lods,
                    _ => Scas,
                };
                self.simple_with(operation, size)?;
                self.i.imm = match self.repeat {
                    0xF2 => REPEAT_NOT_EQUAL,
                    0xF3 => REPEAT,
                    _ => 0,
                };
                if self.is_short_address {
                    self.i.imm |= SHORT_ADDRESS;
                }
                self.i.base = if self.segment != 0 { self.segment } else { ZERO };
                self.segment = 0;
                Some(())
            }
            0xA8 | 0xA9 => {
                self.set(Test, size, Form::RmImm);
                self.i.base = 0;
                self.constant(size);
                Some(())
            }
            0xB0..=0xB7 => {
                self.in_opcode(Mov, BYTE, opcode)?;
                self.i.base = self.byte_register(self.i.base);
                self.i.set_form(Form::RmImm);
                self.constant(BYTE);
                Some(())
            }
            0xB8..=0xBF => {
                let size = self.size();
                self.in_opcode(Mov, size, opcode)?;
                self.i.set_form(Form::RmImm);
                if size == QUAD {
                    self.i.code = MovWide as u16;
                    self.i.reg = self.i.base;
                    self.i.imm = self.next_double();
                    self.i.disp = self.next_double();
                } else {
                    self.constant(size);
                }
                Some(())
            }
            0xC0 | 0xC1 | 0xD0..=0xD3 => {
                let field = self.group(Rol, size, Form::RmImm);
                self.i.code += field as u16;
                match opcode {
                    0xC0 | 0xC1 => self.i.imm = self.next() as u32,
                    0xD0 | 0xD1 => self.i.imm = 1,
                    _ => self.i.set_form(Form::RmCl),
                }
                Some(())
            }
            0xC2 => {
                self.i.imm = self.next_word();
                self.simple(Ret)
            }
            0xC3 => self.simple(Ret),
            0xC6 | 0xC7 => {
                let field = self.group(Mov, size, Form::RmImm);
                self.constant(size);
                (field == 0).then_some(())
            }
            0xC8 => {
                let frame = self.next_word();
                self.i.imm = frame | (self.next() as u32) << 16;
                self.simple_with(Enter, self.stack_size())
            }
            0xC9 => self.simple_with(Leave, self.stack_size()),
            0xCC => self.simple(Breakpoint),
            0xCD => {
                self.next();
                self.simple(Privileged)
            }
            // Returns to other kinds of code. There are none.
            0xCA => {
                self.next_word();
                self.simple(Privileged)
            }
            0xCB | 0xCF => self.simple(Privileged),
            0xD7 => {
                self.simple(Xlat)?;
                self.i.imm = if self.is_short_address { SHORT_ADDRESS } else { 0 };
                self.i.base = if self.segment != 0 { self.segment } else { ZERO };
                self.segment = 0;
                Some(())
            }
            0xD8..=0xDF => {
                // The size only matters to those that save the state of the unit.
                let size = if self.stack_size() == WORD { WORD } else { DOUBLE };
                self.group(X87, size, Form::RegRm);
                self.i.base &= if self.i.is_memory() { !0 } else { 7 };
                self.i.imm = (opcode as u32 & 7) << 8 | self.operand_byte as u32;
                Some(())
            }
            0xE0..=0xE3 => {
                self.i.reg = opcode & 3;
                self.i.set_size(if self.is_short_address { DOUBLE } else { QUAD });
                let distance = self.next_signed();
                self.jump(Loop, distance)
            }
            0xE4..=0xE7 => {
                self.next();
                self.simple(Privileged)
            }
            0xE8 | 0xE9 => {
                let distance = self.next_double();
                self.jump(if opcode == 0xE8 { Call } else { Jmp }, distance)
            }
            0xEB => {
                let distance = self.next_signed();
                self.jump(Jmp, distance)
            }
            0xEC..=0xEF | 0xF4 | 0xFA | 0xFB => self.simple(Privileged),
            // `int1`
            0xF1 => {
                self.i.imm = 1;
                self.simple(Breakpoint)
            }
            0xF5 => self.simple(Cmc),
            0xF6 | 0xF7 => {
                let field = self.group(Test, size, Form::RmImm);
                match field {
                    0 | 1 => {
                        self.constant(size);
                        return Some(());
                    }
                    2 => self.i.code = Not as u16,
                    3 => self.i.code = Neg as u16,
                    _ => self.i.code = Mul.plus(field - 4) as u16,
                }
                self.i.set_form(Form::RmReg);
                Some(())
            }
            0xF8 => self.simple(Clc),
            0xF9 => self.simple(Stc),
            0xFC => self.simple(Cld),
            0xFD => self.simple(Std),
            0xFE | 0xFF => {
                let field = self.group(Inc, size, Form::RmReg);
                match field {
                    0 => {}
                    1 => self.i.code = Dec as u16,
                    _ if opcode == 0xFE => return None,
                    2 | 4 => {
                        self.i.code = if field == 2 { CallTo } else { JmpTo } as u16;
                        self.i.set_size(QUAD);
                    }
                    // To other kinds of code. There are none.
                    3 | 5 if self.i.is_memory() => self.i.code = Privileged as u16,
                    6 => {
                        self.i.code = Push as u16;
                        self.i.set_size(self.stack_size());
                    }
                    _ => return None,
                }
                Some(())
            }
            _ => None,
        }
    }

    fn two_bytes(&mut self, opcode: u8) -> Option<()> {
        let size = if opcode & 1 == 0 { BYTE } else { self.size() };
        match opcode {
            0x01 => {
                let is_rdtscp = self.next() == 0xF9;
                is_rdtscp.then_some(())?;
                self.simple(Rdtscp)
            }
            0x05 => self.simple(Syscall),
            0x06 | 0x08 | 0x09 | 0x30 | 0x32..=0x35 => self.simple(Privileged),
            0x0B => self.simple(Undefined),
            // Instructions that load memory early, or that later CPUs use as hints.
            0x0D | 0x18..=0x1F => {
                self.group(Nop, self.size(), Form::RegRm);
                (opcode != 0x0D || self.i.is_memory()).then_some(())
            }
            0x20..=0x23 => {
                // Control registers and debug registers. Not all of them exist.
                let number = self.next() >> 3 & 7 | (self.rex & 4) << 1;
                let is_control = opcode & 1 == 0;
                let exists = if is_control { matches!(number, 0 | 2..=4 | 8) } else { number < 8 };
                exists.then_some(())?;
                self.simple(Privileged)
            }
            0x31 => self.simple(Rdtsc),
            0x38 => {
                let opcode = self.next();
                self.three_bytes_38(opcode)
            }
            0x3A => {
                let opcode = self.next();
                self.three_bytes_3a(opcode)?;
                self.i.imm = self.next() as u32;
                Some(())
            }
            0x40..=0x4F => {
                self.general(Cmov, self.size(), Form::RegRm)?;
                self.i.imm = opcode as u32 & 15;
                Some(())
            }
            0x80..=0x8F => {
                self.i.reg = opcode & 15;
                let distance = self.next_double();
                self.jump(Jcc, distance)
            }
            0x90..=0x9F => {
                self.group(Set, BYTE, Form::RmReg);
                self.i.imm = opcode as u32 & 15;
                Some(())
            }
            // `fs` and `gs` as registers.
            0xA0 | 0xA1 | 0xA8 | 0xA9 => {
                self.i.reg = if opcode < 0xA8 { 4 } else { 5 };
                let operation = if opcode & 1 == 0 { PushConstant } else { Privileged };
                self.simple_with(operation, self.stack_size())
            }
            0xA2 => self.simple(Cpuid),
            0xA3 => self.general(Bt, size, Form::RmReg),
            0xAB => self.general(Bts, size, Form::RmReg),
            0xB3 => self.general(Btr, size, Form::RmReg),
            0xBB => self.general(Btc, size, Form::RmReg),
            0xBA => {
                let field = self.group(Bt, self.size(), Form::RmImm);
                self.i.code = Bt.plus(field.checked_sub(4)?) as u16;
                self.i.imm = self.next() as u32;
                Some(())
            }
            0xA4 | 0xAC => {
                let operation = if opcode == 0xA4 { Shld } else { Shrd };
                self.general(operation, self.size(), Form::RmReg)?;
                self.i.imm = self.next() as u32;
                Some(())
            }
            0xA5 => self.general(ShldCl, size, Form::RmReg),
            0xAD => self.general(ShrdCl, size, Form::RmReg),
            0xAE => self.group_15(),
            0xAF => self.general(Imul, size, Form::RegRm),
            0xB0 | 0xB1 => self.general(Cmpxchg, size, Form::RmReg),
            0xB6 | 0xBE => {
                let operation = if opcode == 0xB6 { MovzxByte } else { MovsxByte };
                self.general(operation, self.size(), Form::RegRm)?;
                if !self.i.is_memory() {
                    self.i.base = self.byte_register(self.i.base);
                }
                Some(())
            }
            0xB7 | 0xBF => {
                let operation = if opcode == 0xB7 { MovzxWord } else { MovsxWord };
                self.general(operation, size, Form::RegRm)
            }
            0xB8 if self.repeat == 0xF3 => self.general(Popcnt, self.size(), Form::RegRm),
            // `tzcnt` and `lzcnt` look like these with a prefix. A CPU without them ignores it.
            0xBC => self.general(Bsf, self.size(), Form::RegRm),
            0xBD => self.general(Bsr, size, Form::RegRm),
            0xC0 | 0xC1 => self.general(Xadd, size, Form::RmReg),
            0xC3 if self.repeat == 0 && !self.is_word => {
                self.general(Mov, self.wide_size(), Form::RmReg)?;
                self.i.is_memory().then_some(())
            }
            0xC7 => {
                let size = if self.rex & 8 != 0 { VECTOR } else { QUAD };
                let field = self.group(CmpxchgPair, size, Form::RmReg);
                (field == 1 && self.i.is_memory()).then_some(())
            }
            0xC8..=0xCF => self.in_opcode(Bswap, self.size(), opcode),
            // `ud1` and `ud0` have operands.
            0xB9 | 0xFF => {
                self.group(Undefined, DOUBLE, Form::RegRm);
                Some(())
            }
            _ => self.vector(TWO_BYTES[opcode as usize][self.variant()], opcode),
        }
    }

    /// `fxsave` and its relatives.
    fn group_15(&mut self) -> Option<()> {
        let field = self.group(Nop, VECTOR, Form::RmReg);
        // With prefixes, these are instructions that our CPU does not have.
        if self.repeat != 0 || self.is_word {
            return None;
        }
        self.i.code = match (field, self.i.is_memory()) {
            (0, true) => Fxsave,
            (1, true) => Fxrstor,
            (2, true) => Ldmxcsr,
            (3, true) => Stmxcsr,
            // `clflush`
            (7, true) => Nop,
            (6, false) => Fence,
            // `lfence` and `sfence`
            (5 | 7, false) => Nop,
            _ => return None,
        } as u16;
        Some(())
    }

    /// Which column of the table applies: no prefix, 66, F3 or F2.
    fn variant(&self) -> usize {
        match self.repeat {
            0xF3 => 2,
            0xF2 => 3,
            _ => self.is_word as usize,
        }
    }

    fn vector(&mut self, entry: Entry, opcode: u8) -> Option<()> {
        let Entry { operation, shape } = entry;
        if shape == 0 {
            return None;
        }
        if operation == Emms {
            return self.simple(Emms);
        }
        let form = if shape & STORE != 0 { Form::RmReg } else { Form::RegRm };
        let field = self.operands();
        self.set(operation, VECTOR, form);
        if self.i.is_memory() {
            if shape & REGISTER != 0 {
                return None;
            }
        } else if shape & MEMORY != 0 {
            return None;
        }
        if shape & WIDE != 0 {
            self.i.set_size(self.wide_size());
        }
        // There are only 8 MMX registers. The prefix bits do not count.
        if shape & MMX_REG != 0 {
            self.i.reg &= 7;
        }
        if shape & MMX_RM != 0 && !self.i.is_memory() {
            self.i.base &= 7;
        }
        if shape & MMX == MMX {
            self.i.set_size(QUAD);
        }
        if shape & GROUP != 0 {
            // Shifts by a constant: the field says which one.
            let is_vector = shape & MMX_RM == 0;
            let operation = match (opcode, field) {
                (0x71, 2) => Psrlw,
                (0x71, 4) => Psraw,
                (0x71, 6) => Psllw,
                (0x72, 2) => Psrld,
                (0x72, 4) => Psrad,
                (0x72, 6) => Pslld,
                (0x73, 2) => Psrlq,
                (0x73, 6) => Psllq,
                (0x73, 3) if is_vector => Psrldq,
                (0x73, 7) if is_vector => Pslldq,
                _ => return None,
            };
            self.i.code = operation as u16;
            self.i.set_form(Form::RmImm);
        }
        if shape & IMMEDIATE != 0 {
            self.i.imm = self.next() as u32;
        }
        Some(())
    }

    fn three_bytes_38(&mut self, opcode: u8) -> Option<()> {
        if opcode & 0xFE == 0xF0 && self.repeat == 0xF2 {
            // The result has 4 or 8 bytes, and the size is that of the source.
            match opcode {
                0xF0 => self.group(Crc32Byte, BYTE, Form::RegRm),
                _ => self.group(Crc32, self.size(), Form::RegRm),
            };
            return Some(());
        }
        let entry = THREE_BYTES_38.get(opcode as usize)?[self.is_word as usize];
        if self.repeat != 0 {
            return None;
        }
        self.vector(entry, opcode)
    }

    fn three_bytes_3a(&mut self, opcode: u8) -> Option<()> {
        if self.repeat != 0 {
            return None;
        }
        let entry = match (opcode, self.is_word) {
            (0x0F, false) => mmx(Palignr),
            (0x08..=0x0F, true) => vector(
                [Roundps, Roundpd, Roundss, Roundsd, Blendps, Blendpd, Pblendw, Palignr]
                    [opcode as usize - 8],
            ),
            (0x14, true) => with(Pextrb, STORE | WIDE),
            (0x15, true) => with(Pextrw, STORE | WIDE),
            (0x16, true) => with(Pextrd, STORE | WIDE),
            (0x17, true) => {
                self.rex &= !8;
                with(Pextrd, STORE | WIDE)
            }
            (0x20, true) => with(Pinsrb, WIDE),
            (0x21, true) => vector(Insertps),
            (0x22, true) => with(Pinsrd, WIDE),
            (0x40, true) => vector(Dpps),
            (0x41, true) => vector(Dppd),
            (0x42, true) => vector(Mpsadbw),
            (0x60..=0x63, true) => with(Pcmpestrm.plus(opcode - 0x60), WIDE),
            _ => return None,
        };
        // The caller reads the constant.
        self.vector(entry, opcode)
    }

    #[inline(always)]
    fn finish(mut self, pc: u64) -> Option<Instruction> {
        if self.at > MAX_LENGTH {
            return None;
        }
        let mut i = self.i;
        i.length = self.at as u8;
        let next = pc + self.at as u64;
        if self.is_locked {
            if !is_lockable(&i) {
                return None;
            }
            i.set_locked();
        }
        match i.operation() {
            Jmp | Jcc | Call | Loop => {
                i.imm = i.imm.wrapping_add(next as u32);
                i.disp = next as u32;
            }
            Syscall => i.disp = next as u32,
            Lea => {
                self.segment = 0;
                if self.is_short_address && i.size() == QUAD {
                    i.set_size(DOUBLE);
                }
                self.is_short_address = false;
                if i.base == ZERO && i.index == ZERO {
                    let start = if self.is_relative { next } else { 0 };
                    let value = start.wrapping_add(i.disp as i32 as u64);
                    if i.size() == QUAD {
                        i.code = MovWide as u16;
                        i.set_wide_constant(value);
                    } else {
                        i.set_fixed_address(value as u32 as u64);
                    }
                    return Some(i);
                }
            }
            CallTo => i.imm = next as u32,
            // The address is `rdi`, and has a segment like any other.
            Maskmov => {
                i.index = if self.segment != 0 { self.segment } else { ZERO };
                i.imm = if self.is_short_address { SHORT_ADDRESS } else { 0 };
            }
            _ => {}
        }
        if i.is_memory() {
            let constant =
                if self.is_relative { next } else { 0 }.wrapping_add(i.disp as i32 as u64);
            if self.is_short_address && (self.is_relative || i.base == ZERO && i.index == ZERO) {
                i.set_fixed_address(constant as u32 as u64);
            } else if self.is_relative {
                i.set_fixed_address(constant);
            } else if self.is_short_address {
                i.set_short_address();
            }
            if self.segment != 0 {
                i.set_segment(self.segment);
            }
        }
        Some(i)
    }
}

/// Only instructions that change memory can have a `lock` prefix.
fn is_lockable(i: &Instruction) -> bool {
    let is_listed = match i.operation() {
        Add | Or | Adc | Sbb | And | Sub | Xor => i.form() != Form::RegRm,
        Bts | Btr | Btc | Not | Neg | Inc | Dec | Xchg | Xadd | Cmpxchg | CmpxchgPair => true,
        _ => false,
    };
    is_listed && i.is_memory()
}

/// How an instruction with vector registers is encoded.
#[derive(Clone, Copy)]
struct Entry {
    operation: Operation,
    shape: u16,
}

const EXISTS: u16 = 1;
/// The register or memory operand is the result.
const STORE: u16 = 2;
/// There is a general register or an integer in memory, with 4 or 8 bytes.
const WIDE: u16 = 4;
/// The second operand cannot be in memory.
const REGISTER: u16 = 8;
/// The second operand has to be in memory.
const MEMORY: u16 = 16;
/// The register field is part of the opcode.
const GROUP: u16 = 32;
/// A byte follows.
const IMMEDIATE: u16 = 64;
/// The register operand is an MMX register.
const MMX_REG: u16 = 128;
/// The second operand is an MMX register, or memory.
const MMX_RM: u16 = 256;
/// Everything is about 8 bytes.
const MMX: u16 = MMX_REG | MMX_RM;

const NONE: Entry = Entry { operation: Undefined, shape: 0 };

const fn with(operation: Operation, shape: u16) -> Entry {
    Entry { operation, shape: shape | EXISTS }
}

const fn vector(operation: Operation) -> Entry {
    with(operation, 0)
}

const fn mmx(operation: Operation) -> Entry {
    with(operation, MMX)
}

/// For MMX registers without a prefix, and for the others with 66.
const fn both(operation: Operation) -> [Entry; 4] {
    [mmx(operation), vector(operation), NONE, NONE]
}

const fn only_66(entry: Entry) -> [Entry; 4] {
    [NONE, entry, NONE, NONE]
}

/// The same operation without a prefix and with 66.
const fn same(operation: Operation, shape: u16) -> [Entry; 4] {
    [with(operation, shape), with(operation, shape), NONE, NONE]
}

/// `ps`, `pd`, `ss` and `sd`.
const fn floats(first: Operation, shape: u16) -> [Entry; 4] {
    [
        with(first, shape),
        with(first.plus(1), shape),
        with(first.plus(2), shape),
        with(first.plus(3), shape),
    ]
}

/// The opcodes behind 0F, for no prefix, 66, F3 and F2.
static TWO_BYTES: [[Entry; 4]; 256] = {
    let mut t = [[NONE; 4]; 256];
    t[0x10] = [vector(MovVector), vector(MovVector), vector(Movss), vector(Movsd)];
    t[0x11] =
        [with(MovVector, STORE), with(MovVector, STORE), with(Movss, STORE), with(Movsd, STORE)];
    t[0x12] = [vector(Movlps), with(Movlps, MEMORY), vector(Movsldup), vector(Movddup)];
    t[0x13] = same(Movlps, STORE | MEMORY);
    t[0x14] = [vector(Punpckldq), vector(Punpcklqdq), NONE, NONE];
    t[0x15] = [vector(Punpckhdq), vector(Punpckhqdq), NONE, NONE];
    t[0x16] = [vector(Movhps), with(Movhps, MEMORY), vector(Movshdup), NONE];
    t[0x17] = same(Movhps, STORE | MEMORY);
    t[0x28] = same(MovVector, 0);
    t[0x29] = same(MovVector, STORE);
    t[0x2A] = [
        with(Cvtpi2ps, MMX_RM),
        with(Cvtpi2pd, MMX_RM),
        with(Cvtsi2ss, WIDE),
        with(Cvtsi2sd, WIDE),
    ];
    t[0x2B] = same(MovVector, STORE | MEMORY);
    t[0x2C] = [
        with(Cvttps2pi, MMX_REG),
        with(Cvttpd2pi, MMX_REG),
        with(Cvttss2si, WIDE),
        with(Cvttsd2si, WIDE),
    ];
    t[0x2D] = [
        with(Cvtps2pi, MMX_REG),
        with(Cvtpd2pi, MMX_REG),
        with(Cvtss2si, WIDE),
        with(Cvtsd2si, WIDE),
    ];
    t[0x2E] = [vector(Ucomiss), vector(Ucomisd), NONE, NONE];
    t[0x2F] = [vector(Comiss), vector(Comisd), NONE, NONE];

    t[0x50] = [with(Movmskps, REGISTER), with(Movmskpd, REGISTER), NONE, NONE];
    t[0x51] = floats(Sqrtps, 0);
    t[0x52] = [vector(Rsqrtps), NONE, vector(Rsqrtss), NONE];
    t[0x53] = [vector(Rcpps), NONE, vector(Rcpss), NONE];
    t[0x54] = same(Pand, 0);
    t[0x55] = same(Pandn, 0);
    t[0x56] = same(Por, 0);
    t[0x57] = same(Pxor, 0);
    t[0x58] = floats(Addps, 0);
    t[0x59] = floats(Mulps, 0);
    t[0x5A] = [vector(Cvtps2pd), vector(Cvtpd2ps), vector(Cvtss2sd), vector(Cvtsd2ss)];
    t[0x5B] = [vector(Cvtdq2ps), vector(Cvtps2dq), vector(Cvttps2dq), NONE];
    t[0x5C] = floats(Subps, 0);
    t[0x5D] = floats(Minps, 0);
    t[0x5E] = floats(Divps, 0);
    t[0x5F] = floats(Maxps, 0);

    t[0x60] = both(Punpcklbw);
    t[0x61] = both(Punpcklwd);
    t[0x62] = both(Punpckldq);
    t[0x63] = both(Packsswb);
    t[0x64] = both(Pcmpgtb);
    t[0x65] = both(Pcmpgtw);
    t[0x66] = both(Pcmpgtd);
    t[0x67] = both(Packuswb);
    t[0x68] = both(Punpckhbw);
    t[0x69] = both(Punpckhwd);
    t[0x6A] = both(Punpckhdq);
    t[0x6B] = both(Packssdw);
    t[0x6C] = only_66(vector(Punpcklqdq));
    t[0x6D] = only_66(vector(Punpckhqdq));
    t[0x6E] = [with(MovdLoadMmx, WIDE | MMX_REG), with(MovdLoad, WIDE), NONE, NONE];
    t[0x6F] = [mmx(MovVector), vector(MovVector), vector(MovVector), NONE];
    t[0x70] = [
        with(Pshufw, MMX | IMMEDIATE),
        with(Pshufd, IMMEDIATE),
        with(Pshufhw, IMMEDIATE),
        with(Pshuflw, IMMEDIATE),
    ];
    t[0x71] = shift_group();
    t[0x72] = shift_group();
    t[0x73] = shift_group();
    t[0x74] = both(Pcmpeqb);
    t[0x75] = both(Pcmpeqw);
    t[0x76] = both(Pcmpeqd);
    t[0x77] = [vector(Emms), NONE, NONE, NONE];
    t[0x7C] = [NONE, vector(Haddpd), NONE, vector(Haddps)];
    t[0x7D] = [NONE, vector(Hsubpd), NONE, vector(Hsubps)];
    t[0x7E] = [
        with(MovdStoreMmx, STORE | WIDE | MMX_REG),
        with(MovdStore, STORE | WIDE),
        vector(MovqLoad),
        NONE,
    ];
    t[0x7F] = [with(MovVector, MMX | STORE), with(MovVector, STORE), with(MovVector, STORE), NONE];

    t[0xC2] = floats(Cmpps, IMMEDIATE);
    t[0xC4] =
        [with(PinsrwMmx, WIDE | IMMEDIATE | MMX_REG), with(Pinsrw, WIDE | IMMEDIATE), NONE, NONE];
    t[0xC5] = [
        with(PextrwMmx, WIDE | REGISTER | IMMEDIATE | MMX_RM),
        with(Pextrw, WIDE | REGISTER | IMMEDIATE),
        NONE,
        NONE,
    ];
    t[0xC6] = [with(Shufps, IMMEDIATE), with(Shufpd, IMMEDIATE), NONE, NONE];

    t[0xD0] = [NONE, vector(Addsubpd), NONE, vector(Addsubps)];
    t[0xD1] = both(Psrlw);
    t[0xD2] = both(Psrld);
    t[0xD3] = both(Psrlq);
    t[0xD4] = both(Paddq);
    t[0xD5] = both(Pmullw);
    t[0xD6] = [
        NONE,
        with(MovqStore, STORE),
        with(Movq2dq, REGISTER | MMX_RM),
        with(Movdq2q, REGISTER | MMX_REG),
    ];
    t[0xD7] = [with(PmovmskbMmx, REGISTER | MMX_RM), with(Pmovmskb, REGISTER), NONE, NONE];
    t[0xD8] = both(Psubusb);
    t[0xD9] = both(Psubusw);
    t[0xDA] = both(Pminub);
    t[0xDB] = both(Pand);
    t[0xDC] = both(Paddusb);
    t[0xDD] = both(Paddusw);
    t[0xDE] = both(Pmaxub);
    t[0xDF] = both(Pandn);
    t[0xE0] = both(Pavgb);
    t[0xE1] = both(Psraw);
    t[0xE2] = both(Psrad);
    t[0xE3] = both(Pavgw);
    t[0xE4] = both(Pmulhuw);
    t[0xE5] = both(Pmulhw);
    t[0xE6] = [NONE, vector(Cvttpd2dq), vector(Cvtdq2pd), vector(Cvtpd2dq)];
    t[0xE7] = [with(MovVector, MMX | STORE | MEMORY), with(MovVector, STORE | MEMORY), NONE, NONE];
    t[0xE8] = both(Psubsb);
    t[0xE9] = both(Psubsw);
    t[0xEA] = both(Pminsw);
    t[0xEB] = both(Por);
    t[0xEC] = both(Paddsb);
    t[0xED] = both(Paddsw);
    t[0xEE] = both(Pmaxsw);
    t[0xEF] = both(Pxor);
    t[0xF0] = [NONE, NONE, NONE, with(MovVector, MEMORY)];
    t[0xF1] = both(Psllw);
    t[0xF2] = both(Pslld);
    t[0xF3] = both(Psllq);
    t[0xF4] = both(Pmuludq);
    t[0xF5] = both(Pmaddwd);
    t[0xF6] = both(Psadbw);
    t[0xF7] = [with(Maskmov, MMX | REGISTER), with(Maskmov, REGISTER), NONE, NONE];
    t[0xF8] = both(Psubb);
    t[0xF9] = both(Psubw);
    t[0xFA] = both(Psubd);
    t[0xFB] = both(Psubq);
    t[0xFC] = both(Paddb);
    t[0xFD] = both(Paddw);
    t[0xFE] = both(Paddd);
    t
};

const fn shift_group() -> [Entry; 4] {
    [
        with(Psrlw, MMX | REGISTER | GROUP | IMMEDIATE),
        with(Psrlw, REGISTER | GROUP | IMMEDIATE),
        NONE,
        NONE,
    ]
}

/// The opcodes behind 0F 38, for no prefix and for 66.
static THREE_BYTES_38: [[Entry; 2]; 0x42] = {
    const fn both(operation: Operation) -> [Entry; 2] {
        [mmx(operation), vector(operation)]
    }
    const fn one(operation: Operation) -> [Entry; 2] {
        [NONE, vector(operation)]
    }
    let mut t = [[NONE; 2]; 0x42];
    t[0x00] = both(Pshufb);
    t[0x01] = both(Phaddw);
    t[0x02] = both(Phaddd);
    t[0x03] = both(Phaddsw);
    t[0x04] = both(Pmaddubsw);
    t[0x05] = both(Phsubw);
    t[0x06] = both(Phsubd);
    t[0x07] = both(Phsubsw);
    t[0x08] = both(Psignb);
    t[0x09] = both(Psignw);
    t[0x0A] = both(Psignd);
    t[0x0B] = both(Pmulhrsw);
    t[0x10] = one(Pblendvb);
    t[0x14] = one(Blendvps);
    t[0x15] = one(Blendvpd);
    t[0x17] = one(Ptest);
    t[0x1C] = both(Pabsb);
    t[0x1D] = both(Pabsw);
    t[0x1E] = both(Pabsd);
    t[0x20] = one(Pmovsxbw);
    t[0x21] = one(Pmovsxbd);
    t[0x22] = one(Pmovsxbq);
    t[0x23] = one(Pmovsxwd);
    t[0x24] = one(Pmovsxwq);
    t[0x25] = one(Pmovsxdq);
    t[0x28] = one(Pmuldq);
    t[0x29] = one(Pcmpeqq);
    t[0x2A] = [NONE, with(MovVector, MEMORY)];
    t[0x2B] = one(Packusdw);
    t[0x30] = one(Pmovzxbw);
    t[0x31] = one(Pmovzxbd);
    t[0x32] = one(Pmovzxbq);
    t[0x33] = one(Pmovzxwd);
    t[0x34] = one(Pmovzxwq);
    t[0x35] = one(Pmovzxdq);
    t[0x37] = one(Pcmpgtq);
    t[0x38] = one(Pminsb);
    t[0x39] = one(Pminsd);
    t[0x3A] = one(Pminuw);
    t[0x3B] = one(Pminud);
    t[0x3C] = one(Pmaxsb);
    t[0x3D] = one(Pmaxsd);
    t[0x3E] = one(Pmaxuw);
    t[0x3F] = one(Pmaxud);
    t[0x40] = one(Pmulld);
    t[0x41] = one(Phminposuw);
    t
};
