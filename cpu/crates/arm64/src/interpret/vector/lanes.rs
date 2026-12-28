//! Vector registers as lanes.
//!
//! A register is a `u128` in the CPU state, and a [`Vector`] while something is done with
//! it. Do not pass a `u128` along: the compiler then takes it apart into two halves, and
//! every lane of these on its own. With the types of `core::simd`, most operations become
//! one instruction, in wasm too.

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
lanes!(u8x16 i8x16 u16x8 i16x8 u32x4 i32x4 u64x2 i64x2 f32x4 f64x2);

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

/// Lanes that have a type with twice the size.
pub trait Narrow: Lanes {
    type Wide: Lanes;

    /// The lower half of the lanes, each twice as wide.
    fn widen(self) -> Self::Wide;
    /// The lower half of each wide lane, all in the lower half of the register.
    fn narrow(wide: Self::Wide) -> Self;
}

macro_rules! narrow {
    ($($t:ty, $wide:ty, $n:expr, $low:expr;)*) => {$(
        impl Narrow for $t {
            type Wide = $wide;
            #[inline(always)]
            fn widen(self) -> $wide {
                simd_swizzle!(self, $low).cast()
            }
            #[inline(always)]
            fn narrow(wide: $wide) -> Self {
                <$t>::of(wide.vector()).deinterleave(<$t>::splat(0)).0
            }
        }
    )*};
}
narrow! {
    u8x16, u16x8, 8, [0, 1, 2, 3, 4, 5, 6, 7];
    i8x16, i16x8, 8, [0, 1, 2, 3, 4, 5, 6, 7];
    u16x8, u32x4, 4, [0, 1, 2, 3];
    i16x8, i32x4, 4, [0, 1, 2, 3];
    u32x4, u64x2, 2, [0, 1];
    i32x4, i64x2, 2, [0, 1];
}

/// Runs an expression with the lanes that an instruction asks for:
/// `each!(is_unsigned, size, T, |a, b| a + b)`. `T` is the type of `a` and `b`.
macro_rules! each {
    ($unsigned:expr, $size:expr, $($rest:tt)*) => {
        if $unsigned { each_unsigned!($size, $($rest)*) } else { each_signed!($size, $($rest)*) }
    };
}
/// Like `each!`, but only for lanes of 8, 16 and 32 bits.
macro_rules! each_narrow {
    ($unsigned:expr, $size:expr, $($rest:tt)*) => {
        if $unsigned {
            each_narrow_unsigned!($size, $($rest)*)
        } else {
            each_narrow_signed!($size, $($rest)*)
        }
    };
}
macro_rules! each_unsigned {
    ($($all:tt)*) => { by_size!([u8x16 u16x8 u32x4; u64x2] $($all)*) };
}
macro_rules! each_signed {
    ($($all:tt)*) => { by_size!([i8x16 i16x8 i32x4; i64x2] $($all)*) };
}
macro_rules! each_narrow_unsigned {
    ($($all:tt)*) => { by_size!([u8x16 u16x8 u32x4] $($all)*) };
}
macro_rules! each_narrow_signed {
    ($($all:tt)*) => { by_size!([i8x16 i16x8 i32x4] $($all)*) };
}
macro_rules! by_size {
    ([$a:ident $b:ident $c:ident; $d:ident] $size:expr, $($rest:tt)*) => {
        match $size {
            0 => with_lanes!($a, $($rest)*),
            1 => with_lanes!($b, $($rest)*),
            2 => with_lanes!($c, $($rest)*),
            _ => with_lanes!($d, $($rest)*),
        }
    };
    ([$a:ident $b:ident $c:ident] $size:expr, $($rest:tt)*) => {
        match $size {
            0 => with_lanes!($a, $($rest)*),
            1 => with_lanes!($b, $($rest)*),
            _ => with_lanes!($c, $($rest)*),
        }
    };
}
macro_rules! with_lanes {
    ($lanes:ident, $T:ident, |$($x:ident),*| $body:expr) => {{
        type $T = $lanes;
        $(let $x = $T::of($x);)*
        $body.vector()
    }};
}
pub(super) use {
    by_size, each, each_narrow, each_narrow_signed, each_narrow_unsigned, each_signed,
    each_unsigned, with_lanes,
};

#[inline(always)]
pub fn load(register: &u128) -> Vector {
    unsafe { (&raw const *register).cast::<Vector>().read() }
}

#[inline(always)]
pub fn store(register: &mut u128, value: Vector) {
    unsafe { (&raw mut *register).cast::<Vector>().write(value) }
}

/// The lower half. The upper one is 0.
#[inline(always)]
pub fn low(a: Vector) -> Vector {
    join(a, Vector::splat(0))
}

/// The upper half, in the place of the lower one. The new upper half is not defined.
#[inline(always)]
pub fn high(a: Vector) -> Vector {
    simd_swizzle!(u64x2::of(a), [1, 1]).vector()
}

/// A register with the lower halves of two others.
#[inline(always)]
pub fn join(low: Vector, high: Vector) -> Vector {
    simd_swizzle!(u64x2::of(low), u64x2::of(high), [0, 2]).vector()
}

/// A number in the lowest `8 << size` bits. The rest is 0.
#[inline(always)]
pub fn single(size: u32, value: u64) -> Vector {
    match size {
        0 => u32x4::from_array([value as u8 as u32, 0, 0, 0]).vector(),
        1 => u32x4::from_array([value as u16 as u32, 0, 0, 0]).vector(),
        2 => u32x4::from_array([value as u32, 0, 0, 0]).vector(),
        _ => u64x2::from_array([value, 0]).vector(),
    }
}

/// The lowest `bits` bits. The rest is 0.
#[inline(always)]
pub fn keep(a: Vector, bits: u32) -> Vector {
    match bits {
        128 => a,
        64 => low(a),
        _ => (u64x2::of(a) & u64x2::from_array([(1 << bits) - 1, 0])).vector(),
    }
}

/// One lane of `8 << size` bits.
#[inline(always)]
pub fn lane(register: &u128, size: u32, index: u32) -> u64 {
    debug_assert!((index + 1) << size <= 16);
    let bytes = (&raw const *register).cast::<u8>();
    unsafe {
        let place = bytes.add(((index << size) & 15) as usize);
        match size {
            0 => place.read() as u64,
            1 => place.cast::<u16>().read() as u64,
            2 => place.cast::<u32>().read() as u64,
            _ => place.cast::<u64>().read(),
        }
    }
}

/// Changes one lane of `8 << size` bits.
///
/// This writes the whole register, because the next instruction will probably read it. A
/// CPU is slow at that if one part of it was just written.
#[inline(always)]
pub fn set_lane(register: &mut u128, size: u32, index: u32, value: u64) {
    debug_assert!((index + 1) << size <= 16);
    // A window on these can have a lane of ones in any place.
    static ONES: [[u8; 32]; 4] = {
        let mut ones = [[0; 32]; 4];
        let mut size = 0;
        while size < 4 {
            let mut byte = 0;
            while byte < 1 << size {
                ones[size][16 + byte] = 0xFF;
                byte += 1;
            }
            size += 1;
        }
        ones
    };
    let first = 16 - ((index << size) & 15) as usize;
    let window = (&raw const ONES[size as usize & 3]).cast::<u8>().wrapping_add(first);
    let mask = unsafe { window.cast::<Vector>().read_unaligned() };
    let old = load(register);
    store(register, (splat(size, value) & mask) | (old & !mask));
}

/// Fills all lanes of `8 << size` bits with the same value.
#[inline(always)]
pub fn splat(size: u32, value: u64) -> Vector {
    match size {
        0 => u8x16::splat(value as u8),
        1 => u16x8::splat(value as u16).vector(),
        2 => u32x4::splat(value as u32).vector(),
        _ => u64x2::splat(value).vector(),
    }
}
