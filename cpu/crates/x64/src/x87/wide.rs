//! Numbers with 128 bits of precision, for the functions of the x87 unit. The last few bits
//! are not exact, but the results have only 64.

use crate::float::Number;

/// `significand / 2^127 * 2^exponent`. The highest bit is set, except for 0.
#[derive(Clone, Copy, Debug)]
pub struct Wide {
    pub negative: bool,
    pub exponent: i32,
    pub significand: u128,
}

pub const ZERO: Wide = Wide { negative: false, exponent: 0, significand: 0 };
pub const ONE: Wide = Wide { negative: false, exponent: 0, significand: 1 << 127 };
pub const LN_2: Wide =
    Wide { negative: false, exponent: -1, significand: 0xB172_17F7_D1CF_79AB_C9E3_B398_03F2_F6AF };
/// pi / 2
pub const HALF_PI: Wide =
    Wide { negative: false, exponent: 0, significand: 0xC90F_DAA2_2168_C234_C4C6_628B_80DC_1CD1 };

impl Wide {
    /// Brings the highest bit to its place.
    pub fn new(negative: bool, exponent: i32, significand: u128) -> Wide {
        if significand == 0 {
            return ZERO;
        }
        let zeros = significand.leading_zeros();
        Wide { negative, exponent: exponent - zeros as i32, significand: significand << zeros }
    }

    pub fn from(number: &Number) -> Wide {
        Wide::new(number.negative, number.exponent, (number.significand as u128) << 64)
    }

    pub fn from_integer(value: i32) -> Wide {
        Wide::new(value < 0, 127, value.unsigned_abs() as u128)
    }

    pub fn is_zero(&self) -> bool {
        self.significand == 0
    }

    pub fn negated(self) -> Wide {
        Wide { negative: !self.negative, ..self }
    }

    /// Multiplies by a power of 2.
    pub fn scaled(self, exponent: i32) -> Wide {
        Wide { exponent: self.exponent + exponent, ..self }
    }

    pub fn add(self, other: Wide) -> Wide {
        if self.is_zero() || other.is_zero() {
            return if self.is_zero() { other } else { self };
        }
        let (large, small) =
            if self.exponent >= other.exponent { (self, other) } else { (other, self) };
        // One bit of room for the carry.
        let distance = (large.exponent - small.exponent) as u32 + 1;
        let x = large.significand >> 1;
        let y = small.significand.checked_shr(distance).unwrap_or(0);
        let exponent = large.exponent + 1;
        if large.negative == small.negative {
            Wide::new(large.negative, exponent, x + y)
        } else if x >= y {
            Wide::new(large.negative, exponent, x - y)
        } else {
            Wide::new(small.negative, exponent, y - x)
        }
    }

    pub fn sub(self, other: Wide) -> Wide {
        self.add(other.negated())
    }

    pub fn mul(self, other: Wide) -> Wide {
        let halves = |value: u128| (value >> 64, value as u64 as u128);
        let ((a, b), (c, d)) = (halves(self.significand), halves(other.significand));
        let middle = (a * d >> 64) + (b * c >> 64);
        Wide::new(
            self.negative != other.negative,
            self.exponent + other.exponent + 1,
            a * c + middle,
        )
    }

    /// Divides bit by bit.
    pub fn div(self, other: Wide) -> Wide {
        let divisor = other.significand;
        let (mut rest, mut quotient) = (self.significand, 0u128);
        let mut has_carry = false;
        for _ in 0..128 {
            let is_one = has_carry || rest >= divisor;
            if is_one {
                rest = rest.wrapping_sub(divisor);
            }
            quotient = quotient << 1 | is_one as u128;
            has_carry = rest >> 127 != 0;
            rest <<= 1;
        }
        Wide::new(self.negative != other.negative, self.exponent - other.exponent, quotient)
    }

    pub fn div_by(self, divisor: u32) -> Wide {
        Wide::new(self.negative, self.exponent, self.significand / divisor as u128)
    }
}

/// Adds up terms until they no longer matter. Each one follows from the last one and its
/// number.
pub fn series(first: Wide, next: impl Fn(Wide, u32) -> Wide) -> Wide {
    let (mut sum, mut term) = (first, first);
    for n in 1..200 {
        term = next(term, n);
        if term.is_zero() || term.exponent < sum.exponent - 100 {
            break;
        }
        sum = sum.add(term);
    }
    sum
}
