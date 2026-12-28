//! One instruction of a class, and the random state that it runs with.

use crate::class::{Class, Vectors};
use crate::random::Random;
use x64::decode::decode;
use x64::flags;
use x64::instruction::{Form, HIGH, Instruction, Operation, REPEAT, REPEAT_NOT_EQUAL};
use x64::state::{GS, RAX, RBP, RBX, RCX, RDI, RDX, RSI, RSP, ZERO};

/// Instructions access memory in the middle of this. It has the same address for the other CPU
/// and for ours, because addresses are also values in registers.
pub const WINDOW: u64 = 0x0200_0000;
pub const WINDOW_SIZE: usize = 1024;
/// Where the code is. Each case has a slot, and the instruction is in the middle of it.
pub const CODE: u64 = 0x0300_0000;
pub const SLOTS: usize = 256;
pub const SLOT_SIZE: u64 = 1024;
pub const INSTRUCTION: u64 = 512;
/// How far behind the instruction a jump goes.
pub const JUMP: u64 = 64;
/// The start of the `gs` segment.
pub const GS_BASE: u64 = 0x0012_3450;

/// All that an instruction can change, except for memory. Generated code knows the offsets.
#[repr(C, align(64))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct State {
    /// 0
    pub regs: [u64; 16],
    /// 128: RFLAGS
    pub flags: u64,
    /// 136: See `Outcome`.
    pub outcome: u64,
    /// 144
    pub reserved: [u64; 6],
    /// 192: As `fxsave` writes it.
    pub floats: [u128; 32],
}

const _: () = assert!(std::mem::offset_of!(State, floats) == 192);

impl State {
    pub const EMPTY: State =
        State { regs: [0; 16], flags: 0, outcome: 0, reserved: [0; 6], floats: [0; 32] };

    pub fn xmm(&self, number: usize) -> u128 {
        self.floats[10 + number]
    }

    pub fn set_xmm(&mut self, number: usize, value: u128) {
        self.floats[10 + number] = value;
    }

    pub fn mxcsr(&self) -> u32 {
        (self.floats[1] >> 64) as u32
    }

    pub fn set_mxcsr(&mut self, value: u32) {
        self.floats[1] = (value as u128) << 64;
    }
}

/// How an instruction ends: it is done, it has jumped, or it raises a signal.
pub mod outcome {
    pub const DONE: u64 = 0;
    pub const JUMPED: u64 = 1;
    /// Then the number of the signal follows.
    pub const SIGNAL: u64 = 0x100;
}

#[derive(Clone, Copy)]
pub struct Case {
    pub bytes: [u8; 32],
    /// With the jump behind it, if the class has one.
    pub length: usize,
    pub i: Instruction,
    /// The number of the case decides where its code is.
    pub slot: usize,
}

/// Where the instruction of a slot is.
pub const fn code_address(slot: usize) -> u64 {
    CODE + (slot % SLOTS) as u64 * SLOT_SIZE + INSTRUCTION
}

impl Case {
    pub fn pc(&self) -> u64 {
        code_address(self.slot)
    }

    /// Finds an instruction of the class.
    pub fn random(class: &Class, slot: usize, random: &mut Random) -> Case {
        let pc = code_address(slot);
        // Take turns, so that rare instructions are tested as often as others.
        let wanted = class.operations[slot % class.operations.len()];
        for _ in 0..20_000_000u64 {
            let mut bytes = random_code(random);
            let Some(mut i) = decode(&bytes, pc) else { continue };
            if i.operation() != wanted || is_wrong(&bytes, &i) || !is_possible(&i, class) {
                continue;
            }
            let length = i.length as usize;
            if !fix_code(&mut bytes, &mut i, pc) {
                continue;
            }
            let mut all = [0; 32];
            all[..length].copy_from_slice(&bytes[..length]);
            let mut total = length;
            if class.jumps {
                all[length] = 0x70 | random.below(16) as u8;
                all[length + 1] = (JUMP - length as u64 - 2) as u8;
                total += 2;
            }
            return Case { bytes: all, length: total, i, slot };
        }
        panic!("{}: no such instruction: {wanted:?}", class.name);
    }

    /// Makes a case from its bytes. The bytes come from [`Case::random`].
    pub fn new(class: &Class, bytes: &[u8], slot: usize) -> Case {
        let mut all = [0; 32];
        all[..bytes.len()].copy_from_slice(bytes);
        let first: [u8; 16] = all[..16].try_into().unwrap();
        let i = decode(&first, code_address(slot));
        let i = i.unwrap_or_else(|| panic!("{}: {bytes:02x?} is no instruction", class.name));
        Case { bytes: all, length: bytes.len(), i, slot }
    }

    fn has_address(&self) -> bool {
        self.i.is_memory() && self.i.operation() != Operation::Lea
    }

    /// Puts random values into everything that the instruction uses. `state` and `window` have
    /// random contents already.
    pub fn prepare(
        &self,
        class: &Class,
        random: &mut Random,
        state: &mut State,
        window: &mut [u8; WINDOW_SIZE],
    ) {
        use Operation::*;
        let i = &self.i;
        let size = i.size();
        let is_stack = uses_stack(i.operation());
        for number in [RAX, RCX, RDX, i.reg as usize & 15, i.base as usize & 15] {
            state.regs[number] = random.value();
        }
        if i.index < 16 {
            state.regs[i.index as usize] = random.value();
        }
        state.flags = random.next() & flags::ALL as u64 | 0x202;
        for number in [0, i.reg as usize & 15, i.base as usize & 15] {
            state.set_xmm(number, class.vector(random));
        }
        state.set_mxcsr(class.mxcsr(random));
        if matches!(i.operation(), Dpps | Dppd) {
            // See `forgive_flush` in record.rs. Here, it would change the parts of a sum.
            const FLUSH: u32 = 1 << 15;
            state.set_mxcsr(state.mxcsr() & !FLUSH);
        }
        if class.x87 {
            random_x87(random, state, i);
        }

        // Where the instruction accesses memory.
        let mut target = 320 + random.below(256);
        if is_stack {
            target &= !7;
            state.regs[RSP] = WINDOW + target;
            state.regs[RBP] = WINDOW + 256 + (random.below(512) & !7);
            target = 320 + (random.below(256) & !7);
        }
        if needs_alignment(i) {
            target &= !15;
        } else if i.is_locked() || matches!(i.operation(), Xchg | CmpxchgPair) {
            target &= !((1 << size) - 1);
        }
        if matches!(i.operation(), Fxsave | Fxrstor) {
            target = 256;
        }
        let value = class.vector(random).to_le_bytes();
        window[target as usize..][..16].copy_from_slice(&value);

        if self.has_address() {
            self.place(random, state, &mut target);
        }
        let at = target as usize;
        let access = access_size(i);
        let memory = |window: &[u8; WINDOW_SIZE]| {
            let mut bytes = [0; 16];
            bytes[..access].copy_from_slice(&window[at..at + access]);
            u128::from_le_bytes(bytes)
        };

        // These have the dividend, or the lengths of texts.
        let is_in_address =
            i.is_memory() && [RAX, RDX].iter().any(|r| [i.base, i.index].contains(&(*r as u8)));
        match i.operation() {
            Movs | Cmps | Stos | Lods | Scas => {
                self.prepare_strings(random, state, window);
            }
            Xlat => {
                let start = if i.base == GS { GS_BASE } else { 0 };
                let al = state.regs[RAX] & 0xFF;
                state.regs[RBX] = (WINDOW + target).wrapping_sub(start + al);
            }
            Maskmov => {
                let start = if i.index == GS { GS_BASE } else { 0 };
                state.regs[RDI] = (WINDOW + target).wrapping_sub(start);
            }
            Bt | Bts | Btr | Btc if i.is_memory() && i.form() != Form::RmImm => {
                let number = random.below(1024) as i64 - 512;
                let bits = 8 << size;
                let mask = if bits == 64 { u64::MAX } else { (1 << bits) - 1 };
                state.regs[i.reg as usize] = number as u64 & mask | random.next() & !mask;
            }
            Div | Idiv if random.one_in(2) => {
                let divisor = if i.is_memory() {
                    memory(window) as u64
                } else if i.base >= HIGH {
                    return;
                } else {
                    state.regs[i.base as usize]
                };
                if !i.is_memory() && matches!(i.base as usize, RAX | RDX) {
                    return;
                }
                if is_in_address {
                    return;
                }
                set_dividend(random, state, size, divisor, i.operation() == Idiv);
            }
            Cmpxchg if random.one_in(2) => {
                let expected = state.regs[RAX];
                if i.is_memory() {
                    window[at..at + access].copy_from_slice(&expected.to_le_bytes()[..access]);
                } else if i.base < 16 {
                    state.regs[i.base as usize] = expected;
                }
            }
            CmpxchgPair if random.one_in(2) => {
                let half = access / 2;
                window[at..at + half].copy_from_slice(&state.regs[RAX].to_le_bytes()[..half]);
                window[at + half..at + access]
                    .copy_from_slice(&state.regs[RDX].to_le_bytes()[..half]);
            }
            Loop if random.one_in(2) => state.regs[RCX] = random.below(3),
            Rol | Ror | Rcl | Rcr | Shl | Shr | Sal | Sar | ShldCl | ShrdCl
                if random.one_in(2) && ![i.base, i.index].contains(&(RCX as u8)) =>
            {
                state.regs[RCX] = state.regs[RCX] & !0xFF | random.below(70);
            }
            JmpTo | CallTo => {
                let to = (self.pc() + JUMP).to_le_bytes();
                if i.is_memory() {
                    window[at..at + 8].copy_from_slice(&to);
                } else {
                    state.regs[i.base as usize] = self.pc() + JUMP;
                }
            }
            Ret => {
                let stack = (state.regs[RSP] - WINDOW) as usize;
                window[stack..stack + 8].copy_from_slice(&(self.pc() + JUMP).to_le_bytes());
            }
            PopFlags => {
                // No others, because one of them stops the program after every instruction.
                let value = random.next() & (flags::ALL | flags::DF) as u64;
                let stack = (state.regs[RSP] - WINDOW) as usize;
                window[stack..stack + 8].copy_from_slice(&value.to_le_bytes());
            }
            Pcmpestrm | Pcmpestri if random.one_in(2) && !is_in_address => {
                state.regs[RAX] = random.below(40).wrapping_sub(20);
                state.regs[RDX] = random.below(40).wrapping_sub(20);
            }
            Pcmpestrm | Pcmpestri if size == 3 && !is_in_address => {
                // QEMU 10.0 forgets that REX.W makes all 64 bits count.
                state.regs[RAX] = state.regs[RAX] as i32 as u64;
                state.regs[RDX] = state.regs[RDX] as i32 as u64;
            }
            Fxrstor => {
                // Only valid contents of MXCSR.
                let floats = random_floats(random);
                for (n, part) in floats.iter().enumerate() {
                    window[at + 16 * n..][..16].copy_from_slice(&part.to_le_bytes());
                }
            }
            Ldmxcsr => {
                let value = class.mxcsr(random);
                window[at..at + 4].copy_from_slice(&value.to_le_bytes());
            }
            X87 if i.is_memory() && matches!(i.imm >> 8, 0 | 4) => {
                // The same, if the one in memory is a signaling NaN: QEMU changes that into an
                // ordinary one too early.
                let is_nan = if i.imm >> 8 == 0 {
                    f32::from_le_bytes(window[at..at + 4].try_into().unwrap()).is_nan()
                } else {
                    f64::from_le_bytes(window[at..at + 8].try_into().unwrap()).is_nan()
                };
                if is_nan && is_extended_nan(state.floats[2]) {
                    state.floats[2] = ONE;
                }
            }
            Addps | Addss | Subps | Subss | Mulps | Mulss | Divps | Divss => {
                self.avoid_two_nans::<4>(state, &mut window[at..]);
            }
            Addpd | Addsd | Subpd | Subsd | Mulpd | Mulsd | Divpd | Divsd => {
                self.avoid_two_nans::<8>(state, &mut window[at..]);
            }
            _ => {}
        }
    }

    /// With two NaNs, the first one is the result, says the manual. QEMU 10.0 does what the
    /// x87 unit does, and takes the one with the larger significand.
    fn avoid_two_nans<const SIZE: usize>(&self, state: &mut State, memory: &mut [u8]) {
        let is_nan = |lane: &[u8]| match lane.try_into() {
            Ok(bytes) => f32::from_le_bytes(bytes).is_nan(),
            Err(_) => f64::from_le_bytes(lane.try_into().unwrap()).is_nan(),
        };
        let i = &self.i;
        let (first, second) = (i.reg as usize & 15, i.base as usize & 15);
        let mut lanes = if i.is_memory() {
            memory[..16].try_into().unwrap()
        } else {
            state.xmm(second).to_le_bytes()
        };
        for (a, b) in state.xmm(first).to_le_bytes().chunks(SIZE).zip(lanes.chunks_mut(SIZE)) {
            if is_nan(a) && is_nan(b) {
                // Now it is between 1 and 2.
                b[SIZE - 1] &= !0x40;
            }
        }
        if i.is_memory() {
            memory[..access_size(i)].copy_from_slice(&lanes[..access_size(i)]);
        } else if first != second {
            state.set_xmm(second, u128::from_le_bytes(lanes));
        }
    }

    /// Where the instruction accesses memory.
    pub fn address(&self, state: &State) -> u64 {
        let part = |register: u8| match register {
            0..16 => state.regs[register as usize],
            GS => GS_BASE,
            _ => 0,
        };
        let i = &self.i;
        let index = part(i.index) << (i.scale & 3);
        part(i.base).wrapping_add(index).wrapping_add(i.disp as i32 as u64) & u32::MAX as u64
    }

    /// Sets the registers of the address so that it is `target`. If that is not possible,
    /// changes the target a bit.
    fn place(&self, random: &mut Random, state: &mut State, target: &mut u64) {
        let i = &self.i;
        let scale = i.scale as u32 & 3;
        let mut start = i.disp as i32 as u64;
        if i.segment().is_some() || i.base == GS || i.index == GS {
            start = start.wrapping_add(GS_BASE);
        }
        let base = if i.base < 16 { Some(i.base as usize) } else { None };
        let index = if i.index < 16 { Some(i.index as usize) } else { None };
        let wanted = |target: u64| (WINDOW + target).wrapping_sub(start);
        match (base, index) {
            (None, None) => *target = start.wrapping_sub(WINDOW),
            (Some(base), None) => state.regs[base] = wanted(*target),
            (None, Some(index)) => {
                while wanted(*target) & ((1 << scale) - 1) != 0 {
                    *target += 1;
                }
                state.regs[index] = (wanted(*target) as i64 >> scale) as u64;
            }
            (Some(base), Some(index)) if base == index => {
                let factor = 1 + (1u64 << scale);
                while wanted(*target) as i64 % factor as i64 != 0 {
                    *target += 1;
                }
                state.regs[base] = (wanted(*target) as i64 / factor as i64) as u64;
            }
            (Some(base), Some(index)) => {
                // A stack pointer that has to stay where it is.
                if base == RSP && uses_stack(i.operation()) {
                    unreachable!()
                }
                state.regs[index] = random.value();
                state.regs[base] = wanted(*target).wrapping_sub(state.regs[index] << scale);
            }
        }
        if base == Some(RSP) && uses_stack(i.operation()) {
            unreachable!()
        }
    }

    fn prepare_strings(
        &self,
        random: &mut Random,
        state: &mut State,
        window: &mut [u8; WINDOW_SIZE],
    ) {
        let i = &self.i;
        // Few different bytes, so that comparisons find equal ones.
        let letters = random.next() | 1;
        for byte in &mut window[192..832] {
            if random.one_in(8) {
                *byte = (random.next() & letters & 0x41) as u8;
            }
        }
        state.regs[RAX] = state.regs[RAX] & !0xFF | window[400] as u64;
        if random.one_in(2) {
            state.regs[RAX] = 0x4141_4141_4141_4141 * (random.next() & 1);
        }
        state.flags = state.flags & !(flags::DF as u64) | random.next() & flags::DF as u64;
        let most = 160 >> i.size();
        let is_repeated = i.imm & (REPEAT | REPEAT_NOT_EQUAL) != 0;
        let mut count = random.below(most + 1);
        if random.one_in(4) {
            count = random.below(3);
        }
        let mut source = WINDOW + 400 + random.below(200);
        let mut destination = WINDOW + 400 + random.below(200);
        if random.one_in(2) {
            source &= !7;
            destination &= !7;
        }
        if i.base == GS {
            source = source.wrapping_sub(GS_BASE);
        }
        // With short addresses, the upper halves do not count.
        let is_short = i.imm & x64::instruction::SHORT_ADDRESS != 0;
        let noise = if is_short { random.next() << 32 } else { 0 };
        if is_repeated {
            state.regs[RCX] = count | noise;
        }
        // The segment has no short addresses.
        state.regs[RSI] = if is_short { source as u32 as u64 } else { source } | noise;
        state.regs[RDI] = destination | noise;
    }

    /// The flags that the manual leaves open. They can differ.
    pub fn undefined_flags(&self, before: &State) -> u32 {
        use Operation::*;
        use flags::*;
        let i = &self.i;
        let bits = 8u32 << i.size();
        let mask = if bits == 64 { 63 } else { 31 };
        let count = match i.operation() {
            ShldCl | ShrdCl => before.regs[RCX] as u32 & mask,
            _ if i.form() == Form::RmCl => before.regs[RCX] as u32 & mask,
            _ => i.imm & mask,
        };
        match i.operation() {
            And | Or | Xor | Test => AF,
            // Overflow only means something after moving by 1 bit.
            Rol | Ror | Rcl | Rcr if count == 1 => 0,
            Rol | Ror | Rcl | Rcr if count > 1 => OF,
            Shl | Shr | Sal | Sar | Shld | Shrd | ShldCl | ShrdCl if count > 0 => {
                let after = if count == 1 { AF } else { AF | OF };
                let is_long = match i.operation() {
                    Shl | Sal | Shr => count >= bits,
                    Shld | Shrd | ShldCl | ShrdCl => count > bits,
                    _ => false,
                };
                match i.operation() {
                    Shld | Shrd | ShldCl | ShrdCl if is_long => ALL,
                    _ if is_long => after | CF,
                    _ => after,
                }
            }
            Bt | Bts | Btr | Btc => PF | AF | SF | OF,
            Mul | ImulWide | Imul => PF | AF | ZF | SF,
            Div | Idiv => ALL,
            Bsf | Bsr => ALL & !ZF,
            _ => 0,
        }
    }

    /// Is the result undefined? Then only what else happens can be compared.
    pub fn is_undefined(&self, before: &State) -> bool {
        use Operation::*;
        let i = &self.i;
        match i.operation() {
            Shld | Shrd if i.size() == 1 => i.imm & 31 > 16,
            ShldCl | ShrdCl if i.size() == 1 => before.regs[RCX] & 31 > 16,
            _ => false,
        }
    }
}

/// Random bytes that are more often an instruction than others.
fn random_code(random: &mut Random) -> [u8; 16] {
    let mut bytes = (random.next() as u128 | (random.next() as u128) << 64).to_le_bytes();
    let r = random.next();
    let mut at = 0;
    if r & 15 == 0 {
        bytes[at] = 0x67;
        at += 1;
    }
    if r >> 4 & 15 == 0 {
        bytes[at] = 0x65;
        at += 1;
    }
    match r >> 8 & 15 {
        0..=4 => {
            bytes[at] = 0x66;
            at += 1;
        }
        5..=7 => {
            bytes[at] = 0xF3;
            at += 1;
        }
        8 | 9 => {
            bytes[at] = 0xF2;
            at += 1;
        }
        10 => {
            (bytes[at], bytes[at + 1]) = (0x66, 0xF2);
            at += 2;
        }
        11 => {
            bytes[at] = 0xF0;
            at += 1;
        }
        _ => {}
    }
    if r >> 16 & 1 == 0 {
        bytes[at] = 0x40 | (r >> 20) as u8 & 15;
        at += 1;
    }
    match r >> 24 & 7 {
        0..=2 => {}
        3 | 4 => bytes[at] = 0x0F,
        5 | 6 => (bytes[at], bytes[at + 1]) = (0x0F, 0x38),
        _ => (bytes[at], bytes[at + 1]) = (0x0F, 0x3A),
    }
    bytes
}

/// Does QEMU do this wrong?
fn is_wrong(bytes: &[u8], i: &Instruction) -> bool {
    use Operation::*;
    let is_rex = |byte: &u8| byte & 0xF0 == 0x40;
    let is_prefix = |byte: &u8| {
        is_rex(byte) || matches!(byte, 0x26 | 0x2E | 0x36 | 0x3E | 0x64..=0x67 | 0xF0 | 0xF2 | 0xF3)
    };
    let prefixes = bytes.iter().take_while(|byte| is_prefix(byte));
    let has_66_or_repeat = prefixes.clone().any(|byte| matches!(byte, 0x66 | 0xF2 | 0xF3));
    // QEMU says that these do not exist. The manual does not forbid the prefixes, and explains
    // F2 and F3 as hints.
    let is_refused = i.operation() == CmpxchgPair && has_66_or_repeat;
    // Near jumps always use 8 bytes in 64-bit mode, says Intel's manual (f64 in its table of
    // opcodes). QEMU does what AMD's CPUs do, and puts 2 bytes on the stack.
    let has_66 = prefixes.clone().any(|byte| *byte == 0x66);
    let is_short = matches!(i.operation(), Ret | Call | CallTo) && has_66;
    // This constant counts bytes. QEMU takes it for a number with a sign.
    let is_negative = matches!(i.operation(), Ret | Enter) && i.imm & 0x8000 != 0;
    // `invd` and `wbinvd` are only for the operating system. QEMU allows them.
    let opcode = &bytes[prefixes.clone().count()..];
    let is_allowed = opcode.starts_with(&[0x0F, 0x08]) || opcode.starts_with(&[0x0F, 0x09]);
    // See `prepare`: these two registers cannot have an address and a length that QEMU gets
    // right at the same time.
    let uses_lengths = i.is_memory() && [i.base, i.index].iter().any(|r| [0, 2].contains(r));
    let is_cut = matches!(i.operation(), Pcmpestrm | Pcmpestri) && i.size() == 3 && uses_lengths;
    // `fldenv`, `fnsave` and `frstor`: the environment has 28 bytes. With REX.W, QEMU has 56.
    let has_rex_w = prefixes.clone().any(|byte| byte & 0xF8 == 0x48);
    let is_moved = matches!(x87_memory(i), Some((1, 4) | (5, 4 | 6))) && has_rex_w;
    // The manual says that a REX prefix is ignored if another prefix follows. QEMU uses it.
    let mut before_last = prefixes.collect::<Vec<_>>();
    before_last.pop();
    let has_early_rex = before_last.into_iter().any(is_rex);
    is_refused || is_short || is_negative || is_allowed || is_cut || is_moved || has_early_rex
}

/// For an instruction of the x87 unit with an operand in memory: the lower 3 bits of its
/// opcode, and the 3 bits in the byte behind it.
pub fn x87_memory(i: &Instruction) -> Option<(u32, u32)> {
    (i.operation() == Operation::X87 && i.is_memory()).then_some((i.imm >> 8, i.imm >> 3 & 7))
}

fn uses_stack(operation: Operation) -> bool {
    use Operation::*;
    matches!(
        operation,
        Push | PushConstant | Pop | PushFlags | PopFlags | Enter | Leave | Call | CallTo | Ret
    )
}

/// How many bytes an instruction accesses.
fn access_size(i: &Instruction) -> usize {
    1 << i.size().min(4)
}

/// With 16 bytes in memory, most instructions fail if the address is not a multiple of 16.
/// Ours do not care.
fn needs_alignment(i: &Instruction) -> bool {
    i.is_memory() && i.operation() as u16 >= Operation::MovVector as u16
        || i.operation() == Operation::CmpxchgPair
        || matches!(i.operation(), Operation::Fxsave | Operation::Fxrstor)
}

/// Can this instruction be compared?
fn is_possible(i: &Instruction, class: &Class) -> bool {
    use Operation::*;
    // A thread of Linux needs its `fs`.
    if i.base == x64::state::FS || i.index == x64::state::FS || i.segment() == Some(x64::state::FS)
    {
        return false;
    }
    if class.is_locked != (i.is_locked() || (i.operation() == Xchg && i.is_memory()))
        && (class.is_locked || i.is_locked())
    {
        return false;
    }
    if !(class.filter)(i) {
        return false;
    }
    // `fld st(7)` never works: this is the register that has to be empty.
    if i.operation() == X87 && !i.is_memory() && i.imm == 0x1C7 {
        return false;
    }
    if !i.is_memory() || i.operation() == Lea {
        // These need the stack pointer for themselves.
        return !(matches!(i.operation(), JmpTo | CallTo | Push | Pop) && i.base == RSP as u8);
    }
    if uses_stack(i.operation()) && i.base == RSP as u8 {
        return false;
    }
    if matches!(i.operation(), JmpTo | CallTo) && uses_stack(i.operation()) && i.index == RBP as u8
    {
        return false;
    }
    // An address that uses a register twice cannot always be a multiple of 16. And the
    // number of a bit has to be small.
    if needs_alignment(i) || i.is_locked() || matches!(i.operation(), Xchg | CmpxchgPair) {
        if i.base == i.index && i.base < 16 {
            return false;
        }
    }
    if matches!(i.operation(), Bt | Bts | Btr | Btc)
        && i.form() != Form::RmImm
        && (i.reg == i.base || i.reg == i.index)
    {
        return false;
    }
    true
}

/// Changes the constant part of an address, if nothing else can lead it into the window, or
/// to a multiple of 16. Also makes jumps go to the right place.
fn fix_code(bytes: &mut [u8; 16], i: &mut Instruction, pc: u64) -> bool {
    use Operation::*;
    let length = i.length as usize;
    if matches!(i.operation(), Jmp | Jcc | Call | Loop) {
        let wanted = pc + JUMP - pc - length as u64;
        let has_opcode =
            |from_end: usize, opcode: u8| length >= from_end && bytes[length - from_end] == opcode;
        let is_long = i.operation() == Call || has_opcode(5, 0xE9) || has_opcode(6, 0x0F);
        let size = if is_long { 4 } else { 1 };
        bytes[length - size..length].copy_from_slice(&(wanted as u32).to_le_bytes()[..size]);
        let Some(new) = decode(bytes, pc) else { return false };
        *i = new;
        return i.imm as u64 == pc + JUMP && i.length as usize == length;
    }
    if !i.is_memory() || i.operation() == Lea {
        return true;
    }
    let has_registers = i.base < 16 || i.index < 16;
    if has_registers && i.disp & 15 == 0 {
        return true;
    }
    // Find the four bytes by looking at what a change does.
    let mut wanted = if has_registers {
        i.disp & !15
    } else {
        let start = if i.base == GS || i.index == GS { GS_BASE as u32 } else { 0 };
        WINDOW as u32 + 400 - start
    };
    if i.operation() == Fxsave || i.operation() == Fxrstor {
        wanted = wanted / 256 * 256;
    }
    if length >= 9 && matches!(bytes[length - 9], 0xA0..=0xA3) {
        // These have an address with 8 bytes. Ours only looks at 4 of them.
        bytes[length - 4..length].fill(0);
    }
    for at in 1..length.saturating_sub(3) {
        let mut changed = *bytes;
        let old = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        let new = old.wrapping_add(wanted.wrapping_sub(i.disp));
        changed[at..at + 4].copy_from_slice(&new.to_le_bytes());
        if let Some(after) = decode(&changed, pc) {
            let mut expected = *i;
            expected.disp = wanted;
            if after == expected {
                *bytes = changed;
                *i = after;
                return true;
            }
        }
    }
    if !has_registers {
        return false;
    }
    // One byte.
    for at in 1..length {
        let mut changed = *bytes;
        changed[at] &= 0xF0;
        if let Some(after) = decode(&changed, pc) {
            let mut expected = *i;
            expected.disp = i.disp & !15;
            if after == expected {
                *bytes = changed;
                *i = after;
                return true;
            }
        }
    }
    false
}

/// Chooses rdx:rax so that the division has a result.
fn set_dividend(random: &mut Random, state: &mut State, size: u32, divisor: u64, is_signed: bool) {
    let bits = 8u32 << size;
    let mask = if bits == 64 { u64::MAX } else { (1 << bits) - 1 };
    let divisor = divisor & mask;
    if divisor == 0 {
        return;
    }
    let quotient = random.value() & mask;
    let all = if is_signed {
        let extend = |value: u64| ((value << (64 - bits)) as i64 >> (64 - bits)) as i128;
        let (divisor, quotient) = (extend(divisor), extend(quotient));
        let rest = (random.next() as u128 % divisor.unsigned_abs()) as i128;
        let product = divisor * quotient;
        (if product < 0 { product - rest } else { product + rest }) as u128
    } else {
        divisor as u128 * quotient as u128 + random.next() as u128 % divisor as u128
    };
    let (low, high) = (all as u64 & mask, (all >> bits) as u64 & mask);
    if size == 0 {
        state.regs[RAX] = state.regs[RAX] & !0xFFFF | high << 8 | low;
    } else {
        state.regs[RAX] = state.regs[RAX] & !mask | low;
        state.regs[RDX] = state.regs[RDX] & !mask | high;
    }
}

/// A random state of the FPU. In most cases the registers that an instruction uses are not
/// empty.
fn random_x87(random: &mut Random, state: &mut State, i: &Instruction) {
    let r = random.next();
    let mut control = 0x37F;
    if r & 1 != 0 {
        // Rounding and precision. The value 1 for the precision does not exist.
        let precision = [0, 2, 3, 3][(r >> 8) as usize & 3].max(needed_precision(i));
        control = control & !0xF00 | precision << 8 | (r >> 12 & 3) << 10;
    }
    let top = r >> 16 & 7;
    let status = r >> 24 & 0x4700 | top << 11 | r >> 40 & 0x3F & if r & 2 != 0 { 0x3F } else { 0 };
    // QEMU does not notice if a register is empty, or if there is no room for another one.
    let used = match change_of_stack(i) {
        StackChange::Any => r >> 56,
        StackChange::Push => 0xFF & !(1 << ((top + 7) & 7)),
        StackChange::Other => 0xFF,
    };
    state.floats[0] = control as u128 | (status as u128) << 16 | (used as u128) << 32;
    for n in [0, 1, i.base as usize & 7] {
        state.floats[2 + n] = random.extended();
    }
    let is_fscale = !i.is_memory() && i.imm == 0x1FD;
    if is_fscale && is_extended_nan(state.floats[2]) && is_extended_nan(state.floats[3]) {
        // QEMU has a rule of its own for which NaN is the result.
        state.floats[3] = ONE;
    }
}

/// 1 as a number of the x87 unit.
const ONE: u128 = 0x3FFF << 64 | 1 << 63;

fn is_extended_nan(float: u128) -> bool {
    float >> 64 & 0x7FFF == 0x7FFF && float as u64 != 1 << 63
}

/// The smallest precision for which QEMU 10.0 gives the right result. According to the manual,
/// the precision only matters for additions, multiplications, divisions and square roots. In
/// QEMU, numbers that come from memory, `frndint`, `fprem` and `fprem1` depend on it too.
fn needed_precision(i: &Instruction) -> u64 {
    if i.operation() != Operation::X87 {
        return 0;
    }
    match (i.imm >> 8, i.is_memory()) {
        (0 | 1 | 6, true) => 0,
        (2..=5, true) => 2,
        (7, true) => 3,
        (_, false) if matches!(i.imm, 0x1F5 | 0x1F8 | 0x1FC) => 3,
        _ => 0,
    }
}

enum StackChange {
    /// The instruction does not care which registers are used.
    Any,
    Push,
    Other,
}

fn change_of_stack(i: &Instruction) -> StackChange {
    let (opcode, byte) = (i.imm >> 8, i.imm & 0xFF);
    let is_x87 = i.operation() == Operation::X87;
    match (opcode, byte >> 3 & 7, i.is_memory()) {
        _ if !is_x87 => StackChange::Any,
        // fld, fild, fbld
        (1 | 3 | 5 | 7, 0, true) | (3, 5, true) | (7, 4 | 5, true) => StackChange::Push,
        // fldenv, fldcw, fnstenv, fnstcw, frstor, fnsave, fnstsw
        (1, 4.., true) | (5, 4.., true) => StackChange::Any,
        // fld with a register or a constant, fxtract
        (1, 0 | 5, false) => StackChange::Push,
        (1, _, false) if byte == 0xF4 => StackChange::Push,
        // fxam
        (1, _, false) if byte == 0xE5 => StackChange::Any,
        _ => StackChange::Other,
    }
}

/// Contents for all registers, as `fxsave` writes them.
pub fn random_floats(random: &mut Random) -> [u128; 32] {
    let mut floats = [0; 32];
    let r = random.next();
    let top = r >> 16 & 7;
    let status = r >> 24 & 0x4700 | top << 11;
    floats[0] = 0x37F | (status as u128) << 16 | ((r >> 40 & 0xFF) as u128) << 32;
    floats[1] = 0x1F80 << 64;
    for part in &mut floats[2..10] {
        *part = random.extended();
    }
    for part in &mut floats[10..26] {
        *part = random.vector();
    }
    floats
}

/// The state that all runs of a case begin with.
pub fn random_state(class: &Class, random: &mut Random) -> State {
    let mut state = State::EMPTY;
    for value in &mut state.regs {
        *value = random.value();
    }
    state.floats = random_floats(random);
    if class.vectors != Vectors::Any {
        for number in 0..16 {
            state.set_xmm(number, class.vector(random));
        }
    }
    state
}

pub fn is_nothing(i: &Instruction) -> bool {
    i.base == ZERO
}
