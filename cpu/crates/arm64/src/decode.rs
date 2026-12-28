//! Taking instructions apart. For the interpreter and for the translator.

/// The bits `high` to `low` of an instruction, with the numbers from the manual.
#[inline(always)]
pub const fn bits(instruction: u32, high: u32, low: u32) -> u32 {
    (instruction >> low) & (u32::MAX >> (31 - (high - low)))
}

/// The same as a signed number.
#[inline(always)]
pub const fn signed_bits(instruction: u32, high: u32, low: u32) -> i32 {
    (instruction << (31 - high)) as i32 >> (31 - high + low)
}

/// One bit of an instruction.
#[inline(always)]
pub const fn bit(instruction: u32, number: u32) -> bool {
    instruction >> number & 1 != 0
}

/// Is a condition true? `nzcv` has the flags in bits 31 to 28.
#[inline(always)]
pub const fn condition_holds(condition: u32, nzcv: u32) -> bool {
    // For each condition, one bit for each of the 16 combinations of flags.
    const TABLE: [u16; 16] = {
        let mut table = [0; 16];
        let mut flags = 0;
        while flags < 16 {
            let (n, z, c, v) = (flags & 8 != 0, flags & 4 != 0, flags & 2 != 0, flags & 1 != 0);
            let true_for = [z, c, n, v, c && !z, n == v, n == v && !z, true];
            let mut i = 0;
            while i < 8 {
                table[2 * i] |= (true_for[i] as u16) << flags;
                // "Never" does not exist: 15 means always, like 14.
                table[2 * i + 1] |= ((!true_for[i] || i == 7) as u16) << flags;
                i += 1;
            }
            flags += 1;
        }
        table
    };
    TABLE[condition as usize & 15] >> (nzcv >> 28) & 1 != 0
}

/// The constant of a logical instruction such as `and x0, x1, #0xff`: a pattern of
/// ones, rotated and repeated. `None` if the instruction does not exist.
pub const fn logical_immediate(n: u32, rotate: u32, size: u32, is_64: bool) -> Option<u64> {
    let pattern = logical_pattern(n, rotate, size);
    match pattern {
        0 => None,
        _ if is_64 => Some(pattern),
        _ if n == 1 => None,
        _ => Some(pattern as u32 as u64),
    }
}

/// The same with 64 bits, and 0 if the instruction does not exist. Whoever wants 32
/// bits takes the lower half, and has to know that `n` is 0.
#[inline(always)]
pub const fn logical_pattern(n: u32, rotate: u32, size: u32) -> u64 {
    // `n` and `size` give the length of a pattern and how many ones it has. It repeats
    // until it has 64 bits, so that one rotation of everything rotates each part.
    const PATTERNS: [u64; 128] = {
        let mut patterns = [0; 128];
        let mut i = 0;
        while i < 128 {
            // The highest bit in `n` followed by the inverse of `size`.
            let marker = i as u32 ^ 0x3F;
            if marker >= 2 {
                let length = 1 << (31 - marker.leading_zeros());
                let ones = (i as u32 & (length - 1)) + 1;
                if ones < length {
                    let mut pattern = u64::MAX >> (64 - ones);
                    let mut filled = length;
                    while filled < 64 {
                        pattern |= pattern << filled;
                        filled *= 2;
                    }
                    patterns[i] = pattern;
                }
            }
            i += 1;
        }
        patterns
    };
    PATTERNS[((n & 1) << 6 | size & 0x3F) as usize].rotate_right(rotate & 63)
}

/// The second operand of an instruction such as `add x0, x1, w2, sxtw #2`.
#[inline(always)]
pub const fn extend(value: u64, option: u32, shift: u32) -> u64 {
    let value = match option & 7 {
        0 => value as u8 as u64,
        1 => value as u16 as u64,
        2 => value as u32 as u64,
        4 => value as i8 as u64,
        5 => value as i16 as u64,
        6 => value as i32 as u64,
        _ => value,
    };
    value << shift
}
