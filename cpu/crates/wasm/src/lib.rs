//! Writes wasm modules, byte by byte.
//!
//! [`Module`] collects types, imports and functions. [`Code`] writes the body of
//! one function. Nothing is checked here: the browser does that, and the tests
//! run everything. The same input always gives the same bytes, because browsers
//! recognize a module that they have compiled before.
#![cfg_attr(not(test), no_std)]

extern crate alloc;

mod code;
mod module;
pub mod op;

pub use code::{Code, Label, Later};
pub use module::{Limits, Module};
pub use op::{Immediate, Op, Signature};

use alloc::vec::Vec;

/// The type of a value.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Type {
    I32 = 0x7F,
    I64 = 0x7E,
    F32 = 0x7D,
    F64 = 0x7C,
    V128 = 0x7B,
}

/// Numbers have a variable length: 7 bits in each byte, the lowest first.
#[inline]
pub(crate) fn unsigned(to: &mut Vec<u8>, mut n: u32) {
    while n >= 0x80 {
        to.push(n as u8 | 0x80);
        n >>= 7;
    }
    to.push(n as u8);
}

#[inline]
pub(crate) fn signed(to: &mut Vec<u8>, mut n: i64) {
    loop {
        let byte = n as u8 & 0x7F;
        n >>= 7;
        // The last byte's second highest bit is the sign.
        if (n == 0 && byte & 0x40 == 0) || (n == -1 && byte & 0x40 != 0) {
            to.push(byte);
            return;
        }
        to.push(byte | 0x80);
    }
}

pub(crate) fn name(to: &mut Vec<u8>, name: &str) {
    unsigned(to, name.len() as u32);
    to.extend_from_slice(name.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers() {
        let check = |n: i64, expected: &[u8]| {
            let mut to = Vec::new();
            signed(&mut to, n);
            assert_eq!(to, expected, "{n}");
        };
        check(0, &[0]);
        check(63, &[63]);
        check(64, &[0xC0, 0]);
        check(-64, &[0x40]);
        check(-65, &[0xBF, 0x7F]);
        check(-1, &[0x7F]);
        check(i64::MIN, &[0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7F]);
        let mut to = Vec::new();
        unsigned(&mut to, 624_485);
        assert_eq!(to, [0xE5, 0x8E, 0x26]);
    }

    #[test]
    fn instructions_are_unique() {
        for (i, a) in op::ALL.iter().enumerate() {
            assert!(!op::ALL[..i].contains(a), "{a:?}");
        }
    }
}
