//! What instructions do with the condition flags and with registers that hold addresses. The
//! translator asks this before it knows what the rules do, and also for instructions without one.

use crate::decode::{bit, bits};
use translate::FlagUse;

/// See [`translate::Translate::flag_use`].
pub fn flag_use(i: u32) -> FlagUse {
    use FlagUse::*;
    let sets_if = |sets: bool| if sets { Overwrites } else { None };
    match (bits(i, 28, 25), bits(i, 28, 24)) {
        // `adds` `subs` `ands` with a constant
        (0b1000, 0b10001) => sets_if(bit(i, 29) && !bit(i, 23)),
        (0b1001, 0b10010) => sets_if(bits(i, 30, 29) == 3 && !bit(i, 23)),
        (0b1000 | 0b1001, _) => None,
        // `ands` `bics`
        (0b0101, 0b01010) => sets_if(bits(i, 30, 29) == 3),
        // `adds` `subs`
        (0b0101, _) => sets_if(bit(i, 29)),
        (0b1101, 0b11011) => None,
        // With one or two operands.
        (0b1101, _) if bits(i, 23, 21) == 0b110 && !bit(i, 29) => None,
        // `adc` `ccmp` `csel` and so on
        (0b1101, _) => Reads,
        // Loads and stores
        (0b0100 | 0b0110 | 0b1100 | 0b1110, _) => None,
        // `cbz` `tbz` and jumps
        (0b1010 | 0b1011, _) if i >> 24 != 0x54 && i >> 24 != 0xD5 => None,
        // Hints, barriers and `tpidr_el0`
        (0b1010, _) if matches!(i >> 12, 0xD5032 | 0xD5033) => None,
        (0b1010, _) if i & 0xFFDF_FFE0 == 0xD51B_D040 => None,
        // Floating point
        (0b1111, 0b11110) if bit(i, 21) && !bit(i, 31) => match bits(i, 11, 10) {
            0b01 | 0b11 => Reads,
            0b00 if bits(i, 15, 10) == 0b001000 => Overwrites,
            // `fjcvtzs`
            0b00 if bits(i, 20, 10) == 0b111_1000_0000 => Overwrites,
            _ => None,
        },
        (0b0111 | 0b1111, _) => None,
        _ => Reads,
    }
}

/// See [`translate::Translate::changes`]. This says too much rather than too little.
pub fn changes(i: u32) -> u128 {
    // Nobody asks about the stack pointer, and here, 31 is mostly the zero register.
    let register = |n: u32| if n == 31 { 0 } else { 1 << n };
    let (d, n) = (register(bits(i, 4, 0)), register(bits(i, 9, 5)));
    match bits(i, 28, 25) {
        // `add x0, x0, #8`
        0b1000 if i & 0xFFC0_0000 == 0x9100_0000 && d == n => 0,
        // Of all jumps and system instructions, only `mrs` writes to one.
        0b1010 | 0b1011 => {
            if i >> 20 == 0xD53 {
                d
            } else {
                0
            }
        }
        0b0100 | 0b0110 | 0b1100 | 0b1110 => changes_of_access(i, d, n),
        _ => d,
    }
}

fn changes_of_access(i: u32, t: u128, n: u128) -> u128 {
    let register = |n: u32| if n == 31 { 0 } else { 1 << n };
    let is_vector = bit(i, 26);
    let unless_vector = |set: u128| if is_vector { 0 } else { set };
    let unless_upwards = |sign: u32| if bit(i, sign) { n } else { 0 };
    match bits(i, 29, 27) {
        // `ldp` `stp`, perhaps with a change of the base register
        0b101 => {
            let loaded = if bit(i, 22) { t | register(bits(i, 14, 10)) } else { 0 };
            unless_vector(loaded) | if bit(i, 23) { unless_upwards(21) } else { 0 }
        }
        // Atomic and exclusive ones have results in up to three registers.
        0b001 if !is_vector => t | register(bits(i, 20, 16)) | register(bits(i, 14, 10)),
        // `ld1 {v0.16b}, [x0], #16` or `[x0], x1`
        0b001 => {
            if bit(i, 23) && bits(i, 20, 16) != 31 {
                n
            } else {
                0
            }
        }
        // From a label.
        0b011 => unless_vector(t),
        _ => {
            let is_plain = bit(i, 24) || !bit(i, 21) || bits(i, 11, 10) == 0b10;
            let is_store = is_plain && bits(i, 23, 22) == 0;
            let changes_base = !bit(i, 24) && !bit(i, 21) && bit(i, 10);
            let base = if changes_base { unless_upwards(20) } else { 0 };
            base | if is_store { 0 } else { unless_vector(t) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_who_needs_the_flags() {
        use FlagUse::*;
        let cases = [
            (0x9100_2000, None, "add x0, x0, #8"),
            (0xB100_2000, Overwrites, "adds x0, x0, #8"),
            (0xEB01_001F, Overwrites, "cmp x0, x1"),
            (0x8B01_0000, None, "add x0, x0, x1"),
            (0xEA01_001F, Overwrites, "tst x0, x1"),
            (0x8A01_0000, None, "and x0, x0, x1"),
            (0xF240_001F, Overwrites, "tst x0, #1"),
            (0x9240_0000, None, "and x0, x0, #1"),
            (0xD280_0000, None, "mov x0, #0"),
            (0x9A01_0000, Reads, "adc x0, x0, x1"),
            (0xBA01_0000, Reads, "adcs x0, x0, x1"),
            (0xFA41_0000, Reads, "ccmp x0, x1, #0, eq"),
            (0x9A81_0000, Reads, "csel x0, x0, x1, eq"),
            (0x9AC1_0800, None, "udiv x0, x0, x1"),
            (0xDAC0_1000, None, "clz x0, x0"),
            (0x9B01_0800, None, "madd x0, x0, x1, x2"),
            (0x5400_0040, Reads, "b.eq #8"),
            (0xB400_0040, None, "cbz x0, #8"),
            (0xD65F_03C0, None, "ret"),
            (0xD503_201F, None, "nop"),
            (0xD503_3BBF, None, "dmb ish"),
            (0xD53B_D040, None, "mrs x0, tpidr_el0"),
            (0xD53B_4200, Reads, "mrs x0, nzcv"),
            (0xF940_0020, None, "ldr x0, [x1]"),
            (0xF820_0041, None, "ldadd x0, x1, [x2]"),
            (0x1E61_2000, Overwrites, "fcmp d0, d1"),
            (0x1E61_0400, Reads, "fccmp d0, d1, #0, eq"),
            (0x1E61_0C00, Reads, "fcsel d0, d0, d1, eq"),
            (0x1E61_2800, None, "fadd d0, d0, d1"),
            (0x9E78_0000, None, "fcvtzs x0, d0"),
            (0x1E7E_0000, Overwrites, "fjcvtzs w0, d0"),
            (0x4EA1_8400, None, "add v0.4s, v0.4s, v1.4s"),
        ];
        for (i, expected, text) in cases {
            assert_eq!(flag_use(i), expected, "{text}");
        }
    }

    #[test]
    fn knows_what_changes() {
        let cases = [
            (0x9100_2000, 0, "add x0, x0, #8"),
            (0xD100_2000, 1, "sub x0, x0, #8"),
            (0x9100_2020, 1, "add x0, x1, #8"),
            (0x9140_2000, 1, "add x0, x0, #8, lsl #12"),
            (0xF900_0020, 0, "str x0, [x1]"),
            (0xF940_0020, 1, "ldr x0, [x1]"),
            (0xF800_8420, 0, "str x0, [x1], #8"),
            (0xF81F_8420, 2, "str x0, [x1], #-8"),
            (0xF840_8420, 1, "ldr x0, [x1], #8"),
            (0xF85F_8C20, 3, "ldr x0, [x1, #-8]!"),
            (0xF862_6820, 1, "ldr x0, [x1, x2]"),
            (0xF822_6820, 0, "str x0, [x1, x2]"),
            (0xA940_0440, 3, "ldp x0, x1, [x2]"),
            (0xA9BF_0440, 4, "stp x0, x1, [x2, #-16]!"),
            (0xA8C1_0440, 3, "ldp x0, x1, [x2], #16"),
            (0xAD00_0440, 0, "stp q0, q1, [x2]"),
            (0x3CC1_0440, 0, "ldr q0, [x2], #16"),
            (0x4C9F_7040, 0, "st1 {v0.16b}, [x2], #16"),
            (0x4CC3_7040, 4, "ld1 {v0.16b}, [x2], x3"),
            (0xF820_0041, 2, "ldadd x0, x1, [x2]"),
            (0xC801_FC40, 1 << 0 | 1 << 1, "stlxr w1, x0, [x2]"),
            (0xD53B_D040, 1, "mrs x0, tpidr_el0"),
            (0xD51B_D040, 0, "msr tpidr_el0, x0"),
            (0xB400_0040, 0, "cbz x0, #8"),
        ];
        for (i, expected, text) in cases {
            assert_eq!(changes(i), expected, "{text}");
        }
    }
}
