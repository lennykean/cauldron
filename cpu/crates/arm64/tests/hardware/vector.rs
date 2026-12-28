//! Floating point and SIMD.
//!
//! Many patterns also cover numbers that are not in use, to see that they are undefined on
//! both sides. `NEWER` lists what this PC has, but not our CPU.

use crate::class::{ALTERNATIVE_HALF, DEFAULT_NAN, FLUSH_TO_ZERO, ROUNDING};
use arm64::decode::{bit, bits};
use std::sync::OnceLock;

const ALL: u32 = ROUNDING | FLUSH_TO_ZERO | DEFAULT_NAN | ALTERNATIVE_HALF;

classes! {
    // --- Loads and stores
    vector_load_store_offset: "xx 111 1 01 xx iiiiiiiiiiii nnnnn TTTTT", memory;
    vector_load_store_unscaled: "xx 111 1 00 xx 0 iiiiiiiii xx nnnnn TTTTT", memory;
    vector_load_store_index: "xx 111 1 00 xx 1 mmmmm xxx x xx nnnnn TTTTT", memory;
    vector_load_store_pair: "xx 101 1 0xx x iiiiiii UUUUU nnnnn TTTTT", memory, except(loads_twice);
    vector_load_literal: "xx 011 1 00 iiiiiiiiiiiiiiiiiii TTTTT", literal;
    vector_structures: "0 x 0011000 x 000000 xxxx xx nnnnn TTTTT", memory;
    vector_structures_after: "0 x 0011001 x 0 mmmmm xxxx xx nnnnn TTTTT", memory;
    vector_one_lane: "0 x 0011010 x x 00000 xxx x xx nnnnn TTTTT", memory;
    vector_one_lane_after: "0 x 0011011 x x mmmmm xxx x xx nnnnn TTTTT", memory;

    // --- What the PC reports if there is no memory
    fault_vector_offset: "xx 111 1 01 xx iiiiiiiiiiii nnnnn TTTTT", memory, faults;
    fault_vector_unscaled: "xx 111 1 00 xx 0 iiiiiiiii xx nnnnn TTTTT", memory, faults;
    fault_vector_index: "xx 111 1 00 xx 1 mmmmm xxx x 10 nnnnn TTTTT", memory, faults;
    fault_vector_pair: "xx 101 1 0xx x iiiiiii UUUUU nnnnn TTTTT", memory, faults, except(loads_twice);
    fault_vector_literal: "xx 011 1 00 iiiiiiiiiiiiiiiiiii TTTTT", literal, faults;
    fault_vector_structures: "0 x 001100 x x 0 mmmmm xxxx xx nnnnn TTTTT", memory, faults;
    fault_vector_one_lane: "0 x 001101 x x x mmmmm xxx x xx nnnnn TTTTT", memory, faults;

    // --- Single floating point numbers
    fp_two_sources: "000 11110 0x 1 MMMMM xxxx 10 NNNNN DDDDD";
    fp_three_sources: "000 11111 0x x MMMMM x AAAAA NNNNN DDDDD";
    fp_one_source: "000 11110 xx 1 xxxxxx 10000 NNNNN DDDDD", absent(is_newer), fpcr(ALL);
    fp_compare: "000 11110 0x 1 MMMMM 00 1000 NNNNN xx000";
    fp_compare_undefined: "000 11110 xx 1 MMMMM xx 1000 NNNNN xxxxx", absent(is_newer);
    fp_compare_if: "000 11110 0x 1 MMMMM xxxx 01 NNNNN x xxxx";
    fp_select: "000 11110 0x 1 MMMMM xxxx 11 NNNNN DDDDD";
    fp_constant: "000 11110 xx 1 iiiiiiii 100 00000 DDDDD", absent(is_newer);
    fp_to_general: "x00 11110 xx 1 xx x0x 000000 NNNNN ddddd", absent(is_newer);
    fp_move_to_general: "x00 11110 xx 1 xx 110 000000 NNNNN ddddd", absent(is_newer);
    fp_from_general: "x00 11110 xx 1 xx 01x 000000 nnnnn DDDDD", absent(is_newer);
    fp_move_from_general: "x00 11110 xx 1 xx 111 000000 nnnnn DDDDD", absent(is_newer);
    fp_to_general_fixed: "x00 11110 0x 0 11 00x xxxxxx NNNNN ddddd";
    fp_from_general_fixed: "x00 11110 0x 0 00 01x xxxxxx nnnnn DDDDD";

    // --- Lanes that are integers
    vector_three_same: "0 x x 01110 xx 1 MMMMM 0xxxx 1 NNNNN DDDDD";
    vector_three_same_middle: "0 x x 01110 xx 1 MMMMM 10xxx 1 NNNNN DDDDD";
    vector_shift_by_register: "0 x x 01110 xx 1 MMMMM 010xx 1 NNNNN DDDDD";
    vector_three_different: "0 x x 01110 xx 1 MMMMM xxxx 00 NNNNN DDDDD", absent(is_newer);
    vector_one_source: "0 x x 01110 xx 1 0000 0xxxx 10 NNNNN DDDDD", absent(is_newer);
    vector_one_source_narrow: "0 x x 01110 xx 1 0000 10xxx 10 NNNNN DDDDD", absent(is_newer);
    vector_across: "0 x x 01110 xx 1 1000 xxxxx 10 NNNNN DDDDD", absent(is_newer);
    vector_shift_by_constant: "0 x x 011110 xxxx xxx 0xxxx 1 NNNNN DDDDD";
    vector_shift_by_constant_narrow: "0 x x 011110 xxxx xxx 10xxx 1 NNNNN DDDDD";
    vector_by_lane: "0 x x 01111 xx MMMMMM xxxx x 0 NNNNN DDDDD", absent(is_newer);
    vector_rounding_doubling: "0 x 1 01110 xx 0 MMMMM 1000x 1 NNNNN DDDDD";
    vector_dot_product: "0 x x 01110 xx 0 MMMMM 10010 1 NNNNN DDDDD";

    // --- Moving lanes
    vector_copy: "0 x 0 01110000 xxxxx 0 0000 1 NNNNN DDDDD";
    vector_copy_to_lane: "0 x 1 01110000 xxxxx 0 xxxx 1 NNNNN DDDDD";
    vector_copy_from_general: "0 x 0 01110000 xxxxx 0 00x1 1 nnnnn DDDDD";
    vector_copy_to_general: "0 x 0 01110000 xxxxx 0 01x1 1 NNNNN ddddd";
    vector_permute: "0 x 0 01110 xx 0 MMMMM 0 xxx 10 NNNNN DDDDD";
    vector_extract: "0 x 1 01110 xx 0 MMMMM 0 xxxx 0 NNNNN DDDDD";
    vector_look_up: "0 x 0 01110 xx 0 MMMMM 0 xx x 00 NNNNN DDDDD";
    vector_constant: "0 x x 0111100000 xxx xxxx x 1 xxxxx DDDDD", absent(is_newer);

    // --- Lanes that are floating point numbers
    vector_fp_three_same: "0 x x 01110 xx 1 MMMMM 11xxx 1 NNNNN DDDDD", absent(is_newer);
    vector_fp_one_source: "0 x x 01110 xx 1 0000 11xxx 10 NNNNN DDDDD", absent(is_newer);
    vector_fp_compare_zero: "0 x x 01110 1x 1 0000 011xx 10 NNNNN DDDDD";
    vector_fp_convert_format: "0 x x 01110 xx 1 0000 1011x 10 NNNNN DDDDD", absent(is_newer), fpcr(ALL);
    vector_fp_convert_fixed: "0 x x 011110 xxxx xxx 11xxx 1 NNNNN DDDDD", absent(is_newer);
    vector_fp_by_lane: "0 x x 01111 1x MMMMMM xx01 x 0 NNNNN DDDDD", absent(is_newer);

    // --- The same with single lanes
    single_three_same: "01 x 11110 xx 1 MMMMM 0xxxx 1 NNNNN DDDDD";
    single_three_same_more: "01 x 11110 xx 1 MMMMM 1xxxx 1 NNNNN DDDDD", absent(is_newer);
    single_three_different: "01 x 11110 xx 1 MMMMM xxxx 00 NNNNN DDDDD";
    single_one_source: "01 x 11110 xx 1 0000 xxxxx 10 NNNNN DDDDD", absent(is_newer);
    single_pair: "01 x 11110 xx 1 1000 xxxxx 10 NNNNN DDDDD", absent(is_newer);
    single_shift_by_constant: "01 x 111110 xxxx xxx xxxxx 1 NNNNN DDDDD", absent(is_newer);
    single_by_lane: "01 x 11111 xx MMMMMM xxxx x 0 NNNNN DDDDD", absent(is_newer);
    single_rounding_doubling: "01 x 11110 xx 0 MMMMM 1000x 1 NNNNN DDDDD";
    single_copy: "01 x 11110000 xxxxx 0 xxxx 1 NNNNN DDDDD";

    // --- Everything, to see what exists. The registers are always the same.
    everything_fp: "x00 11110 xx x xxxxx xxxxxx 00001 00010", absent(is_newer), runs(4_000_000);
    everything_lanes: "0xx 01110 xx x xxxxx xxxxxx 00001 00010", absent(is_newer), runs(4_000_000);
    everything_lanes_constant: "0xx 01111 xx x xxxxx xxxxxx 00001 00010", absent(is_newer), runs(4_000_000);
    everything_single: "01x 11110 xx x xxxxx xxxxxx 00001 00010", absent(is_newer), runs(4_000_000);
    everything_single_constant: "01x 11111 xx x xxxxx xxxxxx 00001 00010", absent(is_newer), runs(4_000_000);

    // --- Several that depend on each other, for the translator. It only works out the flags of
    // a comparison when something reads them.
    fp_flags_after_compare: "000 11110 0x 1 MMMMM 00 1000 NNNNN xx000
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / 000 11110 0x 1 MMMMM xxxx 11 NNNNN DDDDD / xxx 11010000 mmmmm 000000 sssss ddddd
        / xx0 11010100 nnnnn xxxx 0x ddddd ttttt";
    fp_flags_after_condition: "xx1 01011 00 0 mmmmm 000000 nnnnn 11111
        / 000 11110 0x 1 MMMMM xxxx 01 NNNNN x xxxx / xx0 11010100 aaaaa xxxx 0x uuuuu ttttt
        / xx1 11010010 ttttt xxxx x0 sssss 0 xxxx / 000 11110 0x 1 NNNNN xxxx 01 MMMMM x xxxx
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt";
    fp_flags_then_branch: "000 11110 0x 1 MMMMM 00 1000 NNNNN xx000
        / 0101010 0 iiiiiiiiiiiiiiiiiii 0 cccc", jumps;

    // Few registers, so that nearly every instruction needs the result of another one.
    fp_chain: "000 11110 0z 1 MMMMM xxxx 10 NNNNN 000xx / 000 11110 0z 1 000xx xxxx 10 000xx 000xx
        / 000 11110 0z 1 0000xx 10000 000xx 000xx / 000 11111 0z x 000xx x 000xx 000xx 000xx
        / 000 11110 0z 1 000xx 00 1000 000xx xx000 / 000 11110 0z 1 000xx xxxx 11 000xx 000xx";
    // An instruction for single numbers clears the rest of its register.
    vector_chain: "0xx 01110 xx 1 MMMMM 0xxxx 1 NNNNN 000xx / 000 11110 0x 1 000xx 0xxx 10 000xx 000xx
        / 0xx 01110 xx 1 000xx 10xxx 1 000xx 000xx / 000 11110 0x 1 0000xx 10000 000xx 000xx
        / 0xx 01110 xx 1 000xx 0xxxx 1 000xx 000xx / 0xx 01110 xx 1 000xx 10xxx 1 000xx 000xx";
}

/// `ldp q0, q0, [x1]`: the manual does not say what it does.
fn loads_twice(i: u32) -> bool {
    bit(i, 22) && bits(i, 4, 0) == bits(i, 14, 10)
}

/// What this PC has, but the CPU for our programs does not have. Written like the patterns
/// above.
const NEWER: &[&str] = &[
    // FEAT_FP16: calculating with the half format
    "x00 11110 11 x xxxxx xxxxxx xxxxx xxxxx",
    "000 11111 11 x xxxxx x xxxxx xxxxx xxxxx",
    "0xx 01110 x10 xxxxx 00xxx 1 xxxxx xxxxx",
    "01x 11110 x10 xxxxx 00xxx 1 xxxxx xxxxx",
    "0xx 01110 x 111100 xxxxx 10 xxxxx xxxxx",
    "01x 11110 x 111100 xxxxx 10 xxxxx xxxxx",
    "0x0 01110 xx 11000 011xx 10 xxxxx xxxxx",
    "010 11110 xx 11000 011xx 10 xxxxx xxxxx",
    "0x0 01111 00 xxxxxx 0x01 x 0 xxxxx xxxxx",
    "0xx 01111 00 xxxxxx 1001 x 0 xxxxx xxxxx",
    "010 11111 00 xxxxxx 0x01 x 0 xxxxx xxxxx",
    "01x 11111 00 xxxxxx 1001 x 0 xxxxx xxxxx",
    "0xx 011110 001x xxx 111xx 1 xxxxx xxxxx",
    "01x 111110 001x xxx 111xx 1 xxxxx xxxxx",
    "0xx 0111100000 xxx xxxx 11 xxxxx xxxxx",
    // FEAT_FHM: FMLAL, FMLSL
    "0x0 01110 x01 xxxxx 11101 1 xxxxx xxxxx",
    "0x1 01110 x01 xxxxx 11001 1 xxxxx xxxxx",
    "0x0 01111 10 xxxxxx 0x00 x 0 xxxxx xxxxx",
    "0x1 01111 10 xxxxxx 1x00 x 0 xxxxx xxxxx",
    // FEAT_FCMA: FCMLA, FCADD
    "0x1 01110 xx 0 xxxxx 110xx 1 xxxxx xxxxx",
    "0x1 01110 xx 0 xxxxx 111x0 1 xxxxx xxxxx",
    "0x1 01111 xx xxxxxx 0xx1 x 0 xxxxx xxxxx",
    // FEAT_I8MM: SMMLA, UMMLA, USMMLA, USDOT, SUDOT
    "0xx 01110 10 0 xxxxx 1010x 1 xxxxx xxxxx",
    "0x0 01110 10 0 xxxxx 10011 1 xxxxx xxxxx",
    "0x0 01111 x0 xxxxxx 1111 x 0 xxxxx xxxxx",
    // FEAT_BF16
    "0x1 01110 x1 0 xxxxx 111x1 1 xxxxx xxxxx",
    "0x0 01111 x1 xxxxxx 1111 x 0 xxxxx xxxxx",
    "0x0 01110 10 10000 10110 10 xxxxx xxxxx",
    "000 11110 01 1 000110 10000 xxxxx xxxxx",
    // FEAT_FRINTTS: FRINT32Z, FRINT32X, FRINT64Z, FRINT64X
    "000 11110 0x 1 0100xx 10000 xxxxx xxxxx",
    "0xx 01110 0x 10000 1111x 10 xxxxx xxxxx",
    // FEAT_JSCVT: FJCVTZS
    "000 11110 01 1 11 110 000000 xxxxx xxxxx",
    // FEAT_AES, FEAT_PMULL, FEAT_SHA1, FEAT_SHA256
    "010 01110 00 10100 xxxxx 10 xxxxx xxxxx",
    "0x0 01110 11 1 xxxxx 1110 00 xxxxx xxxxx",
    "010 11110 00 0 xxxxx 0xxx 00 xxxxx xxxxx",
    "010 11110 00 10100 xxxxx 10 xxxxx xxxxx",
];

/// FCVT from the half format to others is as old as the rest.
const HALF_CONVERSION: &str = "000 11110 11 1 0001xx 10000 xxxxx xxxxx";

fn is_newer(i: u32) -> bool {
    static PATTERNS: OnceLock<Vec<(u32, u32)>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| NEWER.iter().map(|text| pattern(text)).collect());
    let matches = |(mask, value): (u32, u32)| i & mask == value;
    patterns.iter().any(|pattern| matches(*pattern)) && !matches(pattern(HALF_CONVERSION))
}

/// The bits that are fixed, and their values.
fn pattern(text: &str) -> (u32, u32) {
    let letters: Vec<_> = text.chars().filter(|letter| *letter != ' ').collect();
    assert_eq!(letters.len(), 32, "{text}");
    letters.iter().fold((0, 0), |(mask, value), letter| {
        (mask << 1 | (*letter != 'x') as u32, value << 1 | (*letter == '1') as u32)
    })
}
