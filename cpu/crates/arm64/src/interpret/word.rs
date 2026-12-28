//! General registers in their two widths: `x0` with 64 bits, `w0` with 32.

use crate::{Cpu, state::SP};

/// The operations that instructions exist for in both widths. An operation on a `w`
/// register sets the upper half of the `x` register to 0.
pub trait Word: Copy + Eq + 'static {
    const BITS: u32;
    const ZERO: Self;
    const ONES: Self;

    fn from_u64(value: u64) -> Self;
    fn to_u64(self) -> u64;

    fn and(self, other: Self) -> Self;
    fn or(self, other: Self) -> Self;
    fn xor(self, other: Self) -> Self;
    fn not(self) -> Self;
    fn add(self, other: Self) -> Self;
    fn sub(self, other: Self) -> Self;
    fn mul(self, other: Self) -> Self;
    /// Shifts by a number modulo the width, as arm64 and wasm do.
    fn shl(self, count: u32) -> Self;
    fn shr(self, count: u32) -> Self;
    fn sar(self, count: u32) -> Self;
    fn ror(self, count: u32) -> Self;
    /// Dividing by 0 gives 0, and the smallest number by -1 gives itself.
    fn unsigned_div(self, by: Self) -> Self;
    fn signed_div(self, by: Self) -> Self;
    fn leading_zeros(self) -> u32;
    fn reverse_bits(self) -> Self;
    fn swap_bytes(self) -> Self;

    /// `self + other`, and the flags in bits 31 to 28.
    fn add_flags(self, other: Self) -> (Self, u32);
    /// `self - other`, and the flags in bits 31 to 28.
    fn sub_flags(self, other: Self) -> (Self, u32);
    /// `self + other + carry`, and the flags in bits 31 to 28.
    fn carry_flags(self, other: Self, carry: bool) -> (Self, u32);
    /// Only negative and zero. The others are 0.
    fn logic_flags(self) -> u32;

    /// Reads a register. 31 is the zero register.
    #[inline(always)]
    fn get(cpu: &Cpu, number: u32) -> Self {
        let number = number as usize & 31;
        // Loading first makes this a selection, which is faster than a jump.
        let value = Self::from_u64(cpu.x[number]);
        if number == SP { Self::ZERO } else { value }
    }

    /// Reads a register. 31 is the stack pointer.
    #[inline(always)]
    fn get_sp(cpu: &Cpu, number: u32) -> Self {
        Self::from_u64(cpu.x[number as usize & 31])
    }

    /// Writes a register. 31 is the zero register.
    #[inline(always)]
    fn set(self, cpu: &mut Cpu, number: u32) {
        let number = number as usize & 31;
        if number != SP {
            cpu.x[number] = self.to_u64();
        }
    }

    /// Writes a register. 31 is the stack pointer.
    #[inline(always)]
    fn set_sp(self, cpu: &mut Cpu, number: u32) {
        cpu.x[number as usize & 31] = self.to_u64();
    }
}

#[inline(always)]
fn flags(negative: bool, zero: bool, carry: bool, overflow: bool) -> u32 {
    (negative as u32) << 31 | (zero as u32) << 30 | (carry as u32) << 29 | (overflow as u32) << 28
}

macro_rules! word {
    ($unsigned:ident, $signed:ident) => {
        impl Word for $unsigned {
            const BITS: u32 = $unsigned::BITS;
            const ZERO: Self = 0;
            const ONES: Self = $unsigned::MAX;

            #[inline(always)]
            fn from_u64(value: u64) -> Self {
                value as Self
            }
            #[inline(always)]
            fn to_u64(self) -> u64 {
                self as u64
            }
            #[inline(always)]
            fn and(self, other: Self) -> Self {
                self & other
            }
            #[inline(always)]
            fn or(self, other: Self) -> Self {
                self | other
            }
            #[inline(always)]
            fn xor(self, other: Self) -> Self {
                self ^ other
            }
            #[inline(always)]
            fn not(self) -> Self {
                !self
            }
            #[inline(always)]
            fn add(self, other: Self) -> Self {
                self.wrapping_add(other)
            }
            #[inline(always)]
            fn sub(self, other: Self) -> Self {
                self.wrapping_sub(other)
            }
            #[inline(always)]
            fn mul(self, other: Self) -> Self {
                self.wrapping_mul(other)
            }
            #[inline(always)]
            fn shl(self, count: u32) -> Self {
                self.wrapping_shl(count)
            }
            #[inline(always)]
            fn shr(self, count: u32) -> Self {
                self.wrapping_shr(count)
            }
            #[inline(always)]
            fn sar(self, count: u32) -> Self {
                (self as $signed).wrapping_shr(count) as Self
            }
            #[inline(always)]
            fn ror(self, count: u32) -> Self {
                self.rotate_right(count & (Self::BITS - 1))
            }
            #[inline(always)]
            fn unsigned_div(self, by: Self) -> Self {
                self.checked_div(by).unwrap_or(0)
            }
            #[inline(always)]
            fn signed_div(self, by: Self) -> Self {
                if by == 0 { 0 } else { (self as $signed).wrapping_div(by as $signed) as Self }
            }
            #[inline(always)]
            fn leading_zeros(self) -> u32 {
                self.leading_zeros()
            }
            #[inline(always)]
            fn reverse_bits(self) -> Self {
                self.reverse_bits()
            }
            #[inline(always)]
            fn swap_bytes(self) -> Self {
                self.swap_bytes()
            }
            #[inline(always)]
            fn add_flags(self, other: Self) -> (Self, u32) {
                let sum = self.wrapping_add(other);
                let overflow = ((self ^ sum) & (other ^ sum)) as $signed;
                (sum, flags((sum as $signed) < 0, sum == 0, sum < self, overflow < 0))
            }
            #[inline(always)]
            fn sub_flags(self, other: Self) -> (Self, u32) {
                let difference = self.wrapping_sub(other);
                let overflow = ((self ^ other) & (self ^ difference)) as $signed;
                let negative = (difference as $signed) < 0;
                (difference, flags(negative, self == other, self >= other, overflow < 0))
            }
            #[inline(always)]
            fn carry_flags(self, other: Self, carry: bool) -> (Self, u32) {
                let (sum, carry1) = self.overflowing_add(other);
                let (sum, carry2) = sum.overflowing_add(carry as Self);
                let overflow = ((self ^ sum) & (other ^ sum)) as $signed;
                (sum, flags((sum as $signed) < 0, sum == 0, carry1 | carry2, overflow < 0))
            }
            #[inline(always)]
            fn logic_flags(self) -> u32 {
                flags((self as $signed) < 0, self == 0, false, false)
            }
        }
    };
}
word!(u32, i32);
word!(u64, i64);
