//! Vector registers as lanes, as in the arm64 interpreter.
//!
//! A register is a `u128` in the CPU state, and a [`Vector`] while something is done with it.
//! From a `u128`, the compiler makes two halves, and takes lanes out of these one by one. With
//! the types of `core::simd`, most operations become one instruction, in wasm too.

use core::mem::transmute;
use core::simd::prelude::*;

/// What a vector register holds. Byte 0 is the lowest one.
pub type Vector = u8x16;

/// One way to divide a register into lanes.
pub trait Lanes: Copy {
    fn of(vector: Vector) -> Self;
    fn vector(self) -> Vector;
}

macro_rules! lanes {
    ($($t:ty)*) => {$(
        impl Lanes for $t {
            #[inline(always)]
            fn of(vector: Vector) -> Self {
                unsafe { transmute::<Vector, Self>(vector) }
            }
            #[inline(always)]
            fn vector(self) -> Vector {
                unsafe { transmute::<Self, Vector>(self) }
            }
        }
    )*};
}
lanes!(u8x16 i8x16 u16x8 i16x8 u32x4 i32x4 u64x2 i64x2 f32x4 f64x2 u128);

/// The result of a comparison: all bits of a lane are 1 where it is true.
macro_rules! masks {
    ($($t:ty)*) => {$(
        impl Lanes for $t {
            #[inline(always)]
            fn of(vector: Vector) -> Self {
                Self::from_simd(Lanes::of(vector))
            }
            #[inline(always)]
            fn vector(self) -> Vector {
                self.to_simd().vector()
            }
        }
    )*};
}
masks!(mask8x16 mask16x8 mask32x4 mask64x2);

#[inline(always)]
pub fn load(register: &u128) -> Vector {
    unsafe { (&raw const *register).cast::<Vector>().read() }
}

#[inline(always)]
pub fn store(register: &mut u128, value: Vector) {
    unsafe { (&raw mut *register).cast::<Vector>().write(value) }
}

/// A register with the lower halves of two others.
#[inline(always)]
pub fn join(low: Vector, high: Vector) -> Vector {
    simd_swizzle!(u64x2::of(low), u64x2::of(high), [0, 2]).vector()
}

/// The lower half of `low`, and the upper half of `high`.
#[inline(always)]
pub fn replace_low(low: Vector, high: Vector) -> Vector {
    simd_swizzle!(u64x2::of(low), u64x2::of(high), [0, 3]).vector()
}
