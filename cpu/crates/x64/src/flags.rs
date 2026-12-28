//! The flags. Most instructions change them, but few programs look at them. So an
//! instruction only stores its operands, and the flags are worked out when somebody asks.
//!
//! Translated code does the same, and stores nothing at all if the next instruction that
//! changes the flags comes before the next one that reads them.

pub const CF: u32 = 1;
pub const PF: u32 = 1 << 2;
pub const AF: u32 = 1 << 4;
pub const ZF: u32 = 1 << 6;
pub const SF: u32 = 1 << 7;
pub const DF: u32 = 1 << 10;
pub const OF: u32 = 1 << 11;

/// The flags that arithmetic changes.
pub const ALL: u32 = CF | PF | AF | ZF | SF | OF;

/// How `a` and `b` turn into flags. For all but the first, the lower 2 bits have the size of
/// the operands: 0 for 1 byte, 3 for 8 bytes. The bits of `a` and `b` above that size can
/// have any value.
pub mod kind {
    /// `a` has the flags at their places in RFLAGS.
    pub const EXPLICIT: u32 = 0;
    /// `a` is the result, which gives ZF, SF and PF. `b` has CF, AF and OF.
    pub const RESULT: u32 = 4;
    /// `a + b`
    pub const ADD: u32 = 8;
    /// `a + b + 1`
    pub const ADD_CARRY: u32 = 12;
    /// `a - b`
    pub const SUB: u32 = 16;
    /// `a - b - 1`
    pub const SUB_BORROW: u32 = 20;
}

/// The flags as they are stored in [`guest::Control`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Flags {
    /// See [`kind`].
    pub kind: u32,
    pub a: u64,
    pub b: u64,
}

/// The flags that follow from a result alone.
#[inline(always)]
fn of_result(result: u64, shift: u32) -> u32 {
    let parity = if (result as u8).count_ones() & 1 == 0 { PF } else { 0 };
    let high = result << shift;
    parity | if high == 0 { ZF } else { 0 } | (high >> 56) as u32 & SF
}

impl Flags {
    /// CF, PF, AF, ZF, SF and OF, at their places in RFLAGS.
    pub fn arithmetic(&self) -> u32 {
        let shift = 64 - (8 << (self.kind & 3));
        let (a, b) = (self.a, self.b);
        match self.kind & !3 {
            kind::EXPLICIT => a as u32,
            kind::RESULT => of_result(a, shift) | b as u32,
            kind @ (kind::ADD | kind::ADD_CARRY) => {
                let carry_in = (kind == kind::ADD_CARRY) as u64;
                let result = a.wrapping_add(b).wrapping_add(carry_in);
                // The carry out of each bit.
                let carries = (a & b) | ((a | b) & !result);
                of_result(result, shift) | of_carries(carries, shift)
            }
            kind => {
                let borrow_in = (kind == kind::SUB_BORROW) as u64;
                let result = a.wrapping_sub(b).wrapping_sub(borrow_in);
                let borrows = (!a & b) | ((!a | b) & result);
                of_result(result, shift) | of_carries(borrows, shift)
            }
        }
    }

    pub fn carry(&self) -> bool {
        let shift = 64 - (8 << (self.kind & 3));
        let (a, b) = (self.a << shift, self.b << shift);
        match self.kind & !3 {
            kind::EXPLICIT => self.a as u32 & CF != 0,
            kind::RESULT => self.b as u32 & CF != 0,
            kind::SUB => a < b,
            kind::SUB_BORROW => a <= b,
            kind::ADD => a.wrapping_add(b) < a,
            _ => a.wrapping_add(b).wrapping_add(1 << shift) <= a,
        }
    }

    /// Is one of the 16 conditions true? Their numbers are those in `jcc`, `setcc` and
    /// `cmovcc`. An odd one is the opposite of the one before.
    #[inline(always)]
    pub fn condition(&self, condition: u8) -> bool {
        if self.kind & !3 == kind::SUB && condition >> 1 != PARITY {
            // Nearly always the operands of `cmp`.
            let shift = 64 - (8 << (self.kind & 3));
            return compare(self.a << shift, self.b << shift, condition);
        }
        if self.kind & !3 == kind::RESULT && condition >> 1 == 2 {
            let shift = 64 - (8 << (self.kind & 3));
            return (self.a << shift == 0) != (condition & 1 != 0);
        }
        condition_of(self.arithmetic(), condition)
    }
}

/// CF, AF and OF from the carries out of all bits.
#[inline(always)]
fn of_carries(carries: u64, shift: u32) -> u32 {
    let high = carries << shift;
    (high >> 63) as u32 | (carries as u32 & 8) << 1 | (((high >> 63 ^ high >> 62) & 1) as u32) << 11
}

/// The conditions `p` and `np`, divided by 2.
pub const PARITY: u8 = 5;

/// Is a condition true after `cmp a, b`? The operands are at the upper end of the 64 bits. So
/// it cannot say anything about the parity, which is that of the lowest byte.
#[inline(always)]
pub fn compare(a: u64, b: u64, condition: u8) -> bool {
    debug_assert!(condition >> 1 != PARITY);
    let is_less = (a as i64) < b as i64;
    let is_true = match condition >> 1 {
        0 => ((a ^ b) & (a ^ a.wrapping_sub(b))) >> 63 != 0,
        1 => a < b,
        2 => a == b,
        3 => a <= b,
        4 => a.wrapping_sub(b) >> 63 != 0,
        6 => is_less,
        _ => is_less || a == b,
    };
    is_true != (condition & 1 != 0)
}

/// Is a condition true with these flags?
#[inline(always)]
pub fn condition_of(flags: u32, condition: u8) -> bool {
    let is_less = (flags & SF != 0) != (flags & OF != 0);
    let is_true = match condition >> 1 {
        0 => flags & OF != 0,
        1 => flags & CF != 0,
        2 => flags & ZF != 0,
        3 => flags & (CF | ZF) != 0,
        4 => flags & SF != 0,
        5 => flags & PF != 0,
        6 => is_less,
        _ => is_less || flags & ZF != 0,
    };
    is_true != (condition & 1 != 0)
}
