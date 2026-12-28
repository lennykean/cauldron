//! Floating point and SIMD, except for the ordinary loads and stores.
//!
//! The table in `mod.rs` finds the group of an instruction, and passes the size of its lanes
//! and similar things as constants. In nearly all groups, the bits 15 to 10 then say which
//! instruction it is. They become a constant too: each of the 64 cases has code of its own,
//! and one jump goes there. That is much faster than one decision after the other.
//!
//! This file has the groups. The files next to it do the work: `loads`, `scalar` for single
//! floating point numbers, `integer`, `shift`, `arrange` and `floats` for lanes, and `float`
//! and `exact` for the arithmetic itself. `common` says what the fast loop contains.
//!
//! These names of constant parameters are the same everywhere:
//!
//! - `OPCODE`: the bits 15 to 10.
//! - `UNSIGNED`: bit 29. Mostly for unsigned numbers, sometimes just another instruction.
//! - `SIZE`: lanes have `8 << SIZE` bits.
//! - `SINGLE`: only uses the lowest lane, as `add d0, d1, d2` does.
//! - `FAST`: runs in the fast loop, which must not call a function. What is not in `common`
//!   returns false there, as if it did not exist, and so do rare cases.

mod arrange;
mod common;
mod exact;
pub mod float;
mod floats;
mod integer;
pub mod lanes;
mod loads;
pub mod scalar;
mod shift;

use crate::Cpu;
use crate::decode::{bit, bits};
pub use arrange::{expand, expand_float};
use float::Rounding;
pub use lanes::Vector;
use lanes::{Lanes, high, keep, lane, load, single, splat, store};
pub use loads::{Part, one_lane, structures};
use scalar::with_env;

/// Runs an expression with the bits 15 to 10 of an instruction as a constant.
macro_rules! with_opcode {
    ($i:expr, $OPCODE:ident => $body:expr) => {
        with_opcode!(@ $i, $OPCODE, $body;
            0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31
            32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59
            60 61 62 63)
    };
    (@ $i:expr, $OPCODE:ident, $body:expr; $($n:literal)*) => {
        match $crate::decode::bits($i, 15, 10) {
            $($n => {
                const $OPCODE: u32 = $n;
                $body
            })*
            _ => false,
        }
    };
}

/// Runs an expression with the format of the lanes and with bit 23, which tells floating
/// point instructions apart. The size of their lanes only needs one bit.
macro_rules! with_floats {
    ($size:expr, $F:ident, $VARIANT:ident => $body:expr) => {
        match $size {
            0 => with_floats!(@ u32, false, $F, $VARIANT => $body),
            1 => with_floats!(@ u64, false, $F, $VARIANT => $body),
            2 => with_floats!(@ u32, true, $F, $VARIANT => $body),
            _ => with_floats!(@ u64, true, $F, $VARIANT => $body),
        }
    };
    (@ $format:ident, $variant:literal, $F:ident, $VARIANT:ident => $body:expr) => {{
        type $F = $format;
        const $VARIANT: bool = $variant;
        $body
    }};
}

/// What the registers `n`, `m` and `d` of an instruction hold.
#[inline(always)]
fn operands(cpu: &Cpu, i: u32) -> [Vector; 3] {
    // Not with `map`: that is a call, and it goes through memory.
    let register = |r: u32| load(&cpu.v[r as usize]);
    [register(bits(i, 9, 5)), register(bits(i, 20, 16)), register(bits(i, 4, 0))]
}

/// Stores the result of an instruction, if it exists.
#[inline(always)]
fn finish(cpu: &mut Cpu, i: u32, result: Option<Vector>) -> bool {
    if let Some(result) = result {
        store(&mut cpu.v[bits(i, 4, 0) as usize], result);
    }
    result.is_some()
}

/// Sets everything to 0 that an instruction does not use: all except for the lowest lane if
/// there is only one, and the upper half unless `q`.
#[inline(always)]
fn used<const SINGLE: bool, const SIZE: u32>(q: bool, a: Vector) -> Vector {
    // Which of the two varies too much for a jump.
    static USED: [[u64; 2]; 2] = [[u64::MAX, 0], [u64::MAX; 2]];
    if SINGLE {
        keep(a, 8 << SIZE)
    } else {
        a & core::simd::u64x2::from_array(USED[q as usize]).vector()
    }
}

/// How many lanes a floating point instruction uses. `None` for a double in half a register:
/// there are other instructions for that.
#[inline(always)]
fn float_lanes<const SINGLE: bool>(is_double: bool, q: bool) -> Option<usize> {
    match (is_double, q) {
        _ if SINGLE => Some(1),
        (false, false) => Some(2),
        (false, true) => Some(4),
        (true, false) => None,
        (true, true) => Some(2),
    }
}

// --- Lanes from registers -----------------------------------------------------------

/// `add v0.4s, v1.4s, v2.4s` and everything else that calculates with the lanes of registers.
#[inline(always)]
pub fn lanes<const SINGLE: bool, const UNSIGNED: bool, const SIZE: u32, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => match const { OPCODE & 3 } {
        0b01 | 0b11 => three_same::<SINGLE, UNSIGNED, SIZE, OPCODE, FAST>(cpu, i),
        0b00 => three_different::<SINGLE, UNSIGNED, SIZE, OPCODE, FAST>(cpu, i),
        _ => match bits(i, 20, 16) {
            0b0000_0 => one_source::<SINGLE, UNSIGNED, SIZE, OPCODE, false, FAST>(cpu, i),
            0b0000_1 => one_source::<SINGLE, UNSIGNED, SIZE, OPCODE, true, FAST>(cpu, i),
            0b1000_0 => across::<SINGLE, UNSIGNED, SIZE, OPCODE, false, FAST>(cpu, i),
            0b1000_1 => across::<SINGLE, UNSIGNED, SIZE, OPCODE, true, FAST>(cpu, i),
            _ => false,
        },
    })
}

#[inline(always)]
fn three_same<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if const { FAST && !common::three_same(SINGLE, UNSIGNED, SIZE, OPCODE) } {
        return false;
    }
    let q = bit(i, 30);
    let [a, b, d] = operands(cpu, i);
    if const { OPCODE < 0b11000_0 } {
        let abd = [a, b, d];
        return integers::<SINGLE, UNSIGNED, SIZE, OPCODE, FAST>(cpu, i, abd);
    }
    with_floats!(SIZE, F, VARIANT => {
        let Some(count) = float_lanes::<SINGLE>(F::BITS == 64, q) else { return false };
        if const { SINGLE && !floats::exists_alone(UNSIGNED, VARIANT, OPCODE) } {
            return false;
        }
        let result = with_env(cpu, |_, env| {
            if const { floats::is_pairwise(UNSIGNED, VARIANT, OPCODE) } {
                let (a, b) = floats::neighbours::<F>(count, a, b);
                return floats::three_same::<F, SINGLE, false, VARIANT, OPCODE, FAST>(
                    env, count, a, b, d,
                );
            }
            floats::three_same::<F, SINGLE, UNSIGNED, VARIANT, OPCODE, FAST>(env, count, a, b, d)
        });
        finish(cpu, i, result)
    })
}

/// An integer instruction like `three_same`, with the values of its registers. The second
/// one can also come from a single lane.
#[inline(always)]
fn integers<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
    [a, b, d]: [Vector; 3],
) -> bool {
    let q = bit(i, 30);
    if const { SINGLE && !integer::exists_alone(SIZE, OPCODE) } {
        return false;
    }
    if const { SIZE == 3 && OPCODE >> 1 != 0b00011 } && !q {
        return false;
    }
    if const { !SINGLE && integer::is_pairwise(UNSIGNED, OPCODE) } {
        return finish(cpu, i, integer::pairwise::<UNSIGNED, SIZE, OPCODE>(!q, a, b));
    }
    let (a, b) = if const { integer::saturates(OPCODE) } {
        (used::<SINGLE, SIZE>(q, a), used::<SINGLE, SIZE>(q, b))
    } else {
        (a, b)
    };
    let result = integer::three_same::<UNSIGNED, SIZE, OPCODE>(&mut cpu.fpsr, a, b, d);
    finish(cpu, i, result.map(|result| used::<SINGLE, SIZE>(q, result)))
}

#[inline(always)]
fn three_different<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    let abd = operands(cpu, i);
    longer::<SINGLE, UNSIGNED, SIZE, OPCODE, FAST>(cpu, i, abd)
}

/// An instruction like `three_different`, with the values of its registers.
#[inline(always)]
fn longer<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
    [mut a, mut b, mut d]: [Vector; 3],
) -> bool {
    // SQDMLAL, SQDMLSL and SQDMULL are the only ones that also exist alone.
    if const { SINGLE && !matches!(OPCODE >> 2, 0b1001 | 0b1011 | 0b1101) || SIZE == 3 } {
        return false;
    }
    if const { FAST && !common::three_different(SINGLE, OPCODE) } {
        return false;
    }
    if SINGLE {
        (a, b) = (keep(a, 8 << SIZE), keep(b, 8 << SIZE));
        d = keep(d, 16 << SIZE);
    }
    let is_upper = bit(i, 30) && !SINGLE;
    let flags = &mut cpu.fpsr;
    let result = integer::three_different::<UNSIGNED, SIZE, OPCODE>(flags, is_upper, a, b, d);
    finish(cpu, i, result)
}

/// `UPPER` is bit 16, which belongs to the number of the instruction here.
#[inline(always)]
fn one_source<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const UPPER: bool,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if const { FAST && !common::one_source(SINGLE, UNSIGNED, SIZE, OPCODE, UPPER) } {
        return false;
    }
    let q = bit(i, 30);
    let [a, _, d] = operands(cpu, i);
    if const { floats::has_one_source(OPCODE, UPPER) } {
        return with_floats!(SIZE, F, VARIANT => {
            if const { SINGLE && !floats::exists_alone_with_one_source(UNSIGNED, VARIANT, OPCODE, UPPER) } {
                return false;
            }
            let Some(count) = float_lanes::<SINGLE>(F::BITS == 64, q) else { return false };
            let result = with_env(cpu, |_, env| {
                floats::one_source::<F, SINGLE, UNSIGNED, VARIANT, OPCODE, UPPER, FAST>(
                    env, count, a,
                )
            });
            finish(cpu, i, result)
        });
    }
    let opcode = const { (UPPER as u32) << 4 | OPCODE >> 2 };
    if const { UPPER && matches!(OPCODE >> 2, 0b0110 | 0b0111) } {
        let is_upper = q && !SINGLE;
        let is_double = SIZE & 1 != 0;
        // FCVTL, FCVTN and FCVTXN. Of these, only the last one exists alone.
        let result = with_env(cpu, |_, env| match (SIZE, opcode, UNSIGNED) {
            _ if SINGLE && !UNSIGNED => None,
            (0 | 1, 0b10111, false) => floats::widen::<FAST>(env, is_double, is_upper, a),
            (0 | 1, 0b10110, false) => {
                let rounding = env.rounding();
                floats::narrow::<FAST>(env, is_double, rounding, is_upper, a, d)
            }
            (1, 0b10110, true) if !FAST => {
                // The upper lane does not count, but any number there could set a flag.
                let a = if SINGLE { keep(a, 64) } else { a };
                floats::narrow::<false>(env, true, Rounding::Odd, is_upper, a, d)
            }
            _ => None,
        });
        return finish(cpu, i, result);
    }

    let changes_size = const { integer::changes_size(OPCODE, UPPER) };
    if SINGLE {
        let exists = match opcode {
            // SUQADD, USQADD, SQABS, SQNEG
            0b00011 | 0b00111 => true,
            0b01000..=0b01011 => SIZE == 3,
            // SQXTN, UQXTN, SQXTUN
            0b10100 => true,
            0b10010 => UNSIGNED,
            _ => false,
        };
        if !exists {
            return false;
        }
    } else if SIZE == 3 && !q {
        return false;
    }
    let flags = &mut cpu.fpsr;
    if changes_size {
        let a = if SINGLE && SIZE < 3 { keep(a, 16 << SIZE) } else { a };
        let is_upper = q && !SINGLE;
        let result = integer::one_source::<UNSIGNED, SIZE, OPCODE, UPPER>(flags, is_upper, a, d);
        return finish(cpu, i, result);
    }
    let (a, d) = (used::<SINGLE, SIZE>(q, a), used::<SINGLE, SIZE>(q, d));
    let result = integer::one_source::<UNSIGNED, SIZE, OPCODE, UPPER>(flags, false, a, d);
    finish(cpu, i, result.map(|result| used::<SINGLE, SIZE>(q, result)))
}

/// One number from all lanes of a register. With `SINGLE`, it has only two.
#[inline(always)]
fn across<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const UPPER: bool,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if const { FAST && !common::across(SINGLE, UNSIGNED, SIZE, OPCODE, UPPER) } {
        return false;
    }
    let q = bit(i, 30);
    let [a, ..] = operands(cpu, i);
    let opcode = const { (UPPER as u32) << 4 | OPCODE >> 2 };
    let is_float = const { matches!(OPCODE >> 2, 0b1100 | 0b1101 | 0b1111) && !UPPER };
    let result = if is_float && UNSIGNED {
        with_floats!(SIZE, F, VARIANT => with_env(cpu, |_, env| {
            if SINGLE {
                floats::pair::<F, VARIANT, FAST>(env, opcode, a)
            } else if !FAST && F::BITS == 32 && q {
                floats::across::<VARIANT>(env, opcode, a)
            } else {
                None
            }
        }))
    } else if SINGLE {
        // ADDP
        if const { SIZE != 3 || UNSIGNED || !UPPER || OPCODE >> 2 != 0b1011 } {
            return false;
        }
        let n = &cpu.v[bits(i, 9, 5) as usize];
        Some(single(3, lane(n, 3, 0).wrapping_add(lane(n, 3, 1))))
    } else {
        let result = integer::across::<UNSIGNED, SIZE, OPCODE, UPPER>(!q, a);
        result.map(|result| single(3, result))
    };
    finish(cpu, i, result)
}

/// ZIP, EXT, TBL, INS and others that move lanes around, and a few that came later.
#[inline(always)]
pub fn moves<const UNSIGNED: bool, const SIZE: u32, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => {
        if const { FAST && !common::moves(UNSIGNED, OPCODE) } {
            return false;
        }
        let q = bit(i, 30);
        let [a, b, _] = operands(cpu, i);
        match const { OPCODE >> 5 << 2 | OPCODE & 3 } {
            0b0_01 | 0b0_11 if SIZE == 0 => arrange::copy::<UNSIGNED, OPCODE>(cpu, i),
            0b0_00 | 0b0_10 if UNSIGNED && SIZE == 0 => {
                finish(cpu, i, arrange::extract::<OPCODE>(q, a, b))
            }
            0b0_10 if !UNSIGNED => {
                finish(cpu, i, arrange::permute::<SIZE, OPCODE>(q, a, b))
            }
            0b0_00 if !UNSIGNED && SIZE == 0 => arrange::look_up::<OPCODE>(cpu, i),
            0b1_01 | 0b1_11 => later::<false, UNSIGNED, SIZE, OPCODE>(cpu, i),
            _ => false,
        }
    })
}

/// SQRDMLAH, SQRDMLSH, SDOT and UDOT, which came with later versions of the architecture.
#[inline(always)]
pub fn later<const SINGLE: bool, const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    let q = bit(i, 30);
    let [a, b, d] = operands(cpu, i).map(|x| used::<SINGLE, SIZE>(q, x));
    let result = match const { OPCODE >> 1 } {
        0b10000 | 0b10001 if UNSIGNED && matches!(SIZE, 1 | 2) => {
            let accumulator = Some((d, bit(i, 11)));
            integer::product_high(&mut cpu.fpsr, SIZE, true, a, b, accumulator)
        }
        0b10010 if SIZE == 2 && !SINGLE => integer::dot_product(UNSIGNED, a, b, d),
        _ => return false,
    };
    finish(cpu, i, Some(result))
}

// --- Single lanes in the place of `moves` -------------------------------------------

/// `mov d0, v1.d[1]`, and SQRDMLAH and SQRDMLSH.
#[inline(always)]
pub fn moves_single<const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (unsigned, size) = (bit(i, 29), bits(i, 23, 22));
    match (unsigned, size, bits(i, 15, 10)) {
        (false, 0, 0b000001) => arrange::copy_single(cpu, i),
        (true, 1, 0b100001) if !FAST => later::<true, true, 1, 0b100001>(cpu, i),
        (true, 1, 0b100011) if !FAST => later::<true, true, 1, 0b100011>(cpu, i),
        (true, 2, 0b100001) if !FAST => later::<true, true, 2, 0b100001>(cpu, i),
        (true, 2, 0b100011) if !FAST => later::<true, true, 2, 0b100011>(cpu, i),
        _ => false,
    }
}

// --- Lanes from a register and a constant -------------------------------------------

/// The first of the instructions with a constant: constants for all lanes, and shifts of
/// lanes with 8 or 16 bits.
#[inline(always)]
pub fn constants<const SINGLE: bool, const UNSIGNED: bool, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => {
        if const { OPCODE & 1 == 0 } {
            return false;
        }
        match bits(i, 20, 19) {
            0b00 => !SINGLE && arrange::constant::<UNSIGNED, OPCODE>(cpu, i),
            0b01 => shift::<SINGLE, UNSIGNED, 0, OPCODE, FAST>(cpu, i),
            _ => shift::<SINGLE, UNSIGNED, 1, OPCODE, FAST>(cpu, i),
        }
    })
}

/// Shifts of lanes with 32 bits.
#[inline(always)]
pub fn shifts<const SINGLE: bool, const UNSIGNED: bool, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => {
        if const { OPCODE & 1 == 0 } {
            return false;
        }
        shift::<SINGLE, UNSIGNED, 2, OPCODE, FAST>(cpu, i)
    })
}

/// Shifts of lanes with 64 bits, and instructions with one of the lanes with 16 bits.
#[inline(always)]
pub fn shifts_or_by_lane<const SINGLE: bool, const UNSIGNED: bool, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => {
        if const { OPCODE & 1 != 0 } {
            shift::<SINGLE, UNSIGNED, 3, OPCODE, FAST>(cpu, i)
        } else {
            with_lane::<SINGLE, UNSIGNED, 1, OPCODE, FAST>(cpu, i)
        }
    })
}

/// Instructions with one of the lanes of a register.
#[inline(always)]
pub fn by_lane<const SINGLE: bool, const UNSIGNED: bool, const SIZE: u32, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    with_opcode!(i, OPCODE => {
        if const { OPCODE & 1 != 0 } {
            return false;
        }
        with_lane::<SINGLE, UNSIGNED, SIZE, OPCODE, FAST>(cpu, i)
    })
}

/// `shl v0.4s, v1.4s, #3`
#[inline(always)]
fn shift<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if const { FAST && !common::shift(SINGLE, UNSIGNED, OPCODE) } {
        return false;
    }
    let q = bit(i, 30);
    let is_upper = q && !SINGLE;
    let [a, _, d] = operands(cpu, i);
    let amount = bits(i, 22, 16);
    match const { OPCODE >> 1 } {
        0b10000..=0b10011 if SIZE < 3 => {
            // SHRN and RSHRN do not exist alone.
            if const { SINGLE && !UNSIGNED && OPCODE >> 1 < 0b10010 } {
                return false;
            }
            let a = if SINGLE { keep(a, 16 << SIZE) } else { a };
            let result = shift::right_and_narrow::<UNSIGNED, SIZE, OPCODE>(
                &mut cpu.fpsr,
                amount,
                a,
                is_upper,
                d,
            );
            finish(cpu, i, result)
        }
        // SSHLL, USHLL
        0b10100 if SIZE < 3 && !SINGLE => {
            let a = if q { high(a) } else { a };
            finish(cpu, i, Some(shift::widen(UNSIGNED, SIZE, amount - (8 << SIZE), a)))
        }
        // SCVTF, UCVTF, FCVTZS, FCVTZU. Those with 16 bits came later.
        0b11100 | 0b11111 if SIZE >= 2 => {
            let Some(count) = float_lanes::<SINGLE>(SIZE == 3, q) else { return false };
            let fraction = (16 << SIZE) - amount;
            let to_integer = const { OPCODE >> 1 == 0b11111 };
            let result = with_env(cpu, |_, env| match SIZE {
                2 => floats::convert_fixed::<u32>(env, UNSIGNED, to_integer, fraction, count, a),
                _ => floats::convert_fixed::<u64>(env, UNSIGNED, to_integer, fraction, count, a),
            });
            finish(cpu, i, result)
        }
        // The rest does not change the size of the lanes. Alone, only those that saturate
        // exist for all sizes.
        0b00000..=0b01111 => {
            let saturates = const { shift::saturates(OPCODE) };
            if SIZE == 3 && !q || SINGLE && SIZE != 3 && !saturates {
                return false;
            }
            let a = if saturates { used::<SINGLE, SIZE>(q, a) } else { a };
            let flags = &mut cpu.fpsr;
            let result = shift::by_constant::<UNSIGNED, SIZE, OPCODE>(flags, amount, a, d);
            finish(cpu, i, result.map(|result| used::<SINGLE, SIZE>(q, result)))
        }
        _ => false,
    }
}

/// `mul v0.4s, v1.4s, v2.s[1]`: the second operand is one lane of a register, and used for
/// all lanes of the first one.
#[inline(always)]
fn with_lane<
    const SINGLE: bool,
    const UNSIGNED: bool,
    const SIZE: u32,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if const { FAST && !common::with_lane(SINGLE, UNSIGNED, OPCODE) } {
        return false;
    }
    let q = bit(i, 30);
    // Small lanes need more bits for the number of the lane, and have fewer for the register.
    let (h, l, m) = (const { OPCODE >> 1 & 1 }, bits(i, 21, 21), bits(i, 20, 16));
    let (index, register) = match SIZE {
        1 => (h << 2 | l << 1 | m >> 4, m & 15),
        2 => (h << 1 | l, m),
        _ => (h, m),
    };
    let b = splat(SIZE, lane(&cpu.v[register as usize], SIZE, index));
    let [a, _, d] = operands(cpu, i);
    let abd = [a, b, d];

    if const { matches!(OPCODE >> 2, 0b0001 | 0b0101) && !UNSIGNED || OPCODE >> 2 == 0b1001 } {
        let Some(count) = float_lanes::<SINGLE>(SIZE == 3, q) else { return false };
        // Lanes with 16 bits came later.
        if SIZE == 1 || SIZE == 3 && l != 0 {
            return false;
        }
        return if SIZE == 2 {
            floats_by_lane::<u32, SINGLE, UNSIGNED, OPCODE, FAST>(cpu, i, count, abd)
        } else {
            floats_by_lane::<u64, SINGLE, UNSIGNED, OPCODE, FAST>(cpu, i, count, abd)
        };
    }
    if SIZE == 3 {
        return false;
    }
    // The same operations have other numbers if the second operand is a whole register.
    match const { OPCODE >> 2 } {
        // MUL, MLA, MLS
        0b1000 if !UNSIGNED => integers::<SINGLE, false, SIZE, 0b10011_1, FAST>(cpu, i, abd),
        0b0000 if UNSIGNED => integers::<SINGLE, false, SIZE, 0b10010_1, FAST>(cpu, i, abd),
        0b0100 if UNSIGNED => integers::<SINGLE, true, SIZE, 0b10010_1, FAST>(cpu, i, abd),
        // SQDMULH, SQRDMULH
        0b1100 if !UNSIGNED => integers::<SINGLE, false, SIZE, 0b10110_1, FAST>(cpu, i, abd),
        0b1101 if !UNSIGNED => integers::<SINGLE, true, SIZE, 0b10110_1, FAST>(cpu, i, abd),
        // SMLAL, SMLSL, SMULL and the unsigned ones
        0b0010 => longer::<SINGLE, UNSIGNED, SIZE, 0b1000_00, FAST>(cpu, i, abd),
        0b0110 => longer::<SINGLE, UNSIGNED, SIZE, 0b1010_00, FAST>(cpu, i, abd),
        0b1010 => longer::<SINGLE, UNSIGNED, SIZE, 0b1100_00, FAST>(cpu, i, abd),
        // SQDMLAL, SQDMLSL, SQDMULL
        0b0011 if !UNSIGNED => longer::<SINGLE, false, SIZE, 0b1001_00, FAST>(cpu, i, abd),
        0b0111 if !UNSIGNED => longer::<SINGLE, false, SIZE, 0b1011_00, FAST>(cpu, i, abd),
        0b1011 if !UNSIGNED => longer::<SINGLE, false, SIZE, 0b1101_00, FAST>(cpu, i, abd),
        // SQRDMLAH, SQRDMLSH
        0b1101 | 0b1111 if UNSIGNED => {
            let [a, b, d] = abd.map(|x| used::<SINGLE, SIZE>(q, x));
            let accumulator = Some((d, const { OPCODE >> 2 == 0b1111 }));
            let result = integer::product_high(&mut cpu.fpsr, SIZE, true, a, b, accumulator);
            finish(cpu, i, Some(result))
        }
        // SDOT, UDOT
        0b1110 if SIZE == 2 && !SINGLE => {
            let result = integer::dot_product(UNSIGNED, a, b, d);
            finish(cpu, i, Some(used::<false, SIZE>(q, result)))
        }
        _ => false,
    }
}

/// FMLA, FMLS, FMUL and FMULX.
#[inline(always)]
fn floats_by_lane<
    F: floats::FloatLane,
    const SINGLE: bool,
    const UNSIGNED: bool,
    const OPCODE: u32,
    const FAST: bool,
>(
    cpu: &mut Cpu,
    i: u32,
    count: usize,
    [a, b, d]: [Vector; 3],
) -> bool {
    use floats::three_same as f;
    let result = with_env(cpu, |_, env| match const { OPCODE >> 2 } {
        0b0001 => f::<F, SINGLE, false, false, 0b11001_1, FAST>(env, count, a, b, d),
        0b0101 => f::<F, SINGLE, false, true, 0b11001_1, FAST>(env, count, a, b, d),
        _ if UNSIGNED => f::<F, SINGLE, false, false, 0b11011_1, FAST>(env, count, a, b, d),
        _ => f::<F, SINGLE, true, false, 0b11011_1, FAST>(env, count, a, b, d),
    });
    finish(cpu, i, result)
}
