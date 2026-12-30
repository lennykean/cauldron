//! Everything apart from floating point and SIMD.
//!
//! What the options leave out is explained next to each function.

use arm64::decode::{bit, bits, signed_bits};

/// Jumps farther than there is empty space around the test.
fn is_far(i: u32) -> bool {
    !(-(1 << 19)..1 << 19).contains(&signed_bits(i, 25, 0))
}

/// `wfe` and `wfi` can wait for a long time. `xpaclri` changes the link register on a PC with
/// pointer authentication. macOS turns off the other hints for it, but Linux does not.
fn is_special_hint(i: u32) -> bool {
    let number = bits(i, 11, 5);
    let is_authentication = matches!(number, 8 | 10 | 12 | 14 | 24..=31);
    i >> 12 == 0xD5032
        && (matches!(number, 2 | 3 | 7) || is_authentication && cfg!(target_os = "linux"))
}

/// `svc` would call the system of this PC, and macOS ends programs for some numbers of `brk`.
fn is_call_or_break(i: u32) -> bool {
    matches!(i & 0xFFE0_001F, 0xD400_0001 | 0xD420_0000)
}

/// `cfinv` has four bits that should be 0. Some CPUs ignore them, and for others it is undefined then.
fn is_unclear_carry(i: u32) -> bool {
    i & 0xFFFF_F0FF == 0xD500_401F && bits(i, 11, 8) != 0
}

/// `ldr x0, label` has a test of its own.
fn is_literal(i: u32) -> bool {
    bits(i, 29, 27) == 0b011 && !bit(i, 24)
}

/// `dc` and `ic` with an address. The zero register has none, and `ic ivau` ends with an exit
/// of its own.
fn is_cache_operation(i: u32) -> bool {
    i & 0xFFFF_F0E0 == 0xD50B_7020
}
fn has_no_address(i: u32) -> bool {
    bits(i, 4, 0) == 31 || bits(i, 11, 8) == 5
}

/// System registers that only exist here, or have another value here. The interpreter answers
/// for registers that describe the CPU, as Linux does.
fn is_other_register(i: u32) -> bool {
    let (op1, n) = (bits(i, 18, 16), bits(i, 15, 12));
    bit(i, 20) && (op1 != 3 || matches!(n, 0 | 9 | 11 | 13 | 14 | 15))
}

/// Everything that is newer than our CPU. What this PC does not have is undefined on both
/// sides, so it does not matter here.
fn is_new(i: u32) -> bool {
    // Pointer authentication: `pacia x0, x1`, `pacga`, `ldraa`, `braa`, `retaa`.
    let is_authentication = i & 0xFFFF_0000 == 0xDAC1_0000
        || i & 0xFFE0_FC00 == 0x9AC0_3000
        || i & 0xFF20_0400 == 0xF820_0400
        || i & 0xFE00_0800 == 0xD600_0800;
    // `ldlar` and `stllr` for limited ordering regions.
    let is_ordered = i & 0x3FA0_8000 == 0x0880_0000;
    // A whole group that was empty: `ldapur` and `stlur`, `stg` and others for the tags of memory,
    // `cpyp` and `setp`, `ldiapp`, pairs of 128 bits.
    let is_other_load = i & 0x3F00_0000 == 0x1900_0000;
    // Tags of memory: `stgp`, `addg` and `subg`, `subp` and `subps`, `irg` and `gmi`.
    let is_tag = i & 0xFE40_0000 == 0x6800_0000 && bits(i, 24, 23) != 0
        || i & 0x1F80_0000 == 0x1180_0000
        || i & 0xDFE0_FC00 == 0x9AC0_0000
        || i & 0xFFE0_F800 == 0x9AC0_1000;
    // `smax`, `ctz`, `cnt` and `abs` for general registers.
    let is_simple = i & 0x7FE0_F000 == 0x1AC0_6000
        || i & 0x7FFF_F000 == 0x5AC0_1000 && bits(i, 11, 10) > 1
        || i & 0x7FFF_FC00 == 0x5AC0_2000;
    // `ld64b`, `st64b` and `st64bv`.
    let is_large = i & 0xFFE0_8C00 == 0xF820_8000 && matches!(bits(i, 14, 12), 1 | 2 | 3 | 5);
    // `msr` with a constant for SSBS, DIT, SVCR and TCO, `sb`, `dsb` with `nXS`, `wfet` and `wfit`,
    // `xaflag` and `axflag`.
    let is_state = i & 0xFFFF_F01F == 0xD503_401F && matches!(bits(i, 7, 5), 1..=4)
        || i & 0xFFFF_F0FF == 0xD503_30FF
        || i & 0xFFFF_F3FF == 0xD503_323F
        || i & 0xFFFF_FFC0 == 0xD503_1000
        || i & 0xFFFF_F0FF == 0xD500_403F
        || i & 0xFFFF_F0FF == 0xD500_405F;
    // The registers SVCR, DIT, SSBS and TCO, FPMR, and the random numbers of RNDR and RNDRRS.
    let is_state_register = i & 0xFFDF_FF00 == 0xD51B_4200
        && matches!(bits(i, 7, 5), 2 | 5 | 6 | 7)
        || i & 0xFFDF_FFE0 == 0xD51B_4440
        || i & 0xFFFF_FFC0 == 0xD53B_2400;
    // `dc cvap`, `dc cvadp`, and all those for the tags of memory. Only five are as old as our CPU:
    // `dc zva`, `ic ivau`, `dc cvac`, `dc cvau` and `dc civac`.
    let is_cache = i & 0xFFFF_F000 == 0xD50B_7000
        && !(bits(i, 7, 5) == 1 && matches!(bits(i, 11, 8), 4 | 5 | 10 | 11 | 14));
    is_authentication
        || is_ordered
        || is_other_load
        || is_tag
        || is_simple
        || is_large
        || is_state
        || is_state_register
        || is_cache
}

/// A CPU can have more bits in FPCR: for exceptions, FIZ, AH and NEP, and some without a meaning.
const OF_FPCR: u64 = !0x003F_FF07;
const FZ16: u64 = 1 << 19;

/// Some CPUs keep the flags of 32-bit programs in FPSR, and others do not.
const OF_FPSR: u32 = !0xF000_0000;

/// What a PC can have in places that are reserved for our CPU: SVE and SME, and what Apple has
/// added for itself (`mul53lo`, `wkdmc`, AMX).
fn is_extension(i: u32) -> bool {
    let kind = bits(i, 28, 25);
    kind == 0b0010 || kind == 0 && bit(i, 31) || matches!(i >> 12, 0x200 | 0x201)
}

classes! {
    // --- Calculate with a constant
    add_immediate: "xxx 100010 x iiiiiiiiiiii nnnnn ddddd";
    logical_immediate: "xxx 100100 x rrrrrr ssssss nnnnn ddddd";
    move_wide: "xxx 100101 xx iiiiiiiiiiiiiiii ddddd";
    bit_field: "xxx 100110 x rrrrrr ssssss nnnnn ddddd";
    extract: "x 00 100111 x 0 mmmmm ssssss nnnnn ddddd";
    address: "x ii 10000 iiiiiiiiiiiiiiiiiii ddddd";

    // --- Calculate with registers
    logical_shifted: "xxx 01010 xx x mmmmm ssssss nnnnn ddddd";
    add_shifted: "xxx 01011 xx 0 mmmmm ssssss nnnnn ddddd";
    add_extended: "xxx 01011 00 1 mmmmm ooo iii nnnnn ddddd";
    add_with_carry: "xxx 11010000 mmmmm 000000 nnnnn ddddd";
    rotate_into_flags: "101 11010000 iiiiii 00001 nnnnn 0 xxxx";
    set_flags_from: "001 11010000 000000 x 0010 nnnnn 0 1101";
    compare_if: "x x 1 11010010 mmmmm cccc x 0 nnnnn 0 xxxx";
    select: "x x 0 11010100 mmmmm cccc xx nnnnn ddddd";
    multiply: "x 00 11011 xxx mmmmm x aaaaa nnnnn ddddd";
    divide: "x 00 11010110 mmmmm 00001 x nnnnn ddddd";
    shift_by_register: "x 00 11010110 mmmmm 0010 xx nnnnn ddddd";
    checksum: "x 00 11010110 mmmmm 010 x xx nnnnn ddddd";
    one_source: "x 10 11010110 0000x xxxxxx nnnnn ddddd", absent(is_new);

    // --- Jump
    branch: "x 00101 iiiiiiiiiiiiiiiiiiiiiiiiii", jumps, except(is_far);
    branch_if: "0101010 0 iiiiiiiiiiiiiiiiiii 0 cccc", jumps;
    branch_if_zero: "x 011010 x iiiiiiiiiiiiiiiiiii ttttt", jumps;
    branch_if_bit: "x 011011 x xxxxx iiiiiiiiiiiiii ttttt", jumps;
    branch_register: "1101011 00xx 11111 000000 nnnnn 00000", jumps;

    // --- Load and store
    load_unsigned: "xx 111 0 01 xx iiiiiiiiiiii nnnnn ttttt", memory;
    load_signed: "xx 111 0 00 xx 0 iiiiiiiii xx nnnnn ttttt", memory;
    load_indexed: "xx 111 0 00 xx 1 mmmmm ooo x 10 nnnnn ttttt", memory;
    load_pair: "xx 101 0 0 xx x iiiiiii uuuuu nnnnn ttttt", memory, absent(is_new);

    load_literal: "xx 011 0 00 iiiiiiiiiiiiiiiiiii ttttt", literal;

    // --- Load and store: ordered and atomic
    load_ordered: "xx 001000 1 x 0 11111 x 11111 nnnnn ttttt", aligned, absent(is_new);
    change: "xx 111 0 00 xx 1 sssss xxxx 00 nnnnn ttttt", aligned;
    compare_and_swap: "xx 001000 1 x 1 sssss x 11111 nnnnn ttttt", aligned;
    compare_and_swap_pair: "0x 001000 0 x 1 sssss x 11111 nnnnn ttttt", aligned;
    load_exclusive: "xx 001000 0 1 0 11111 x 11111 nnnnn ttttt", aligned;
    load_exclusive_pair: "1x 001000 0 1 1 11111 x uuuuu nnnnn ttttt", aligned;
    store_without_load: "xx 001000 0 0 0 sssss x 11111 nnnnn ttttt", aligned;
    store_pair_without_load: "1x 001000 0 0 1 sssss x uuuuu nnnnn ttttt", aligned;
    exclusive: "zz 001000 0 1 0 11111 x 11111 nnnnn ttttt
        / zz 001000 0 0 0 sssss x 11111 nnnnn ddddd", aligned;
    exclusive_pair: "1z 001000 0 1 1 11111 x uuuuu nnnnn ttttt
        / 1z 001000 0 0 1 sssss x aaaaa nnnnn ddddd", aligned;
    exclusive_twice: "zz 001000 0 1 0 11111 x 11111 nnnnn ttttt
        / zz 001000 0 0 0 sssss x 11111 nnnnn ttttt
        / zz 001000 0 0 0 sssss x 11111 nnnnn ttttt", aligned;
    clear_exclusive: "zz 001000 0 1 0 11111 x 11111 nnnnn ttttt
        / 11010101000000110011 xxxx 010 11111", aligned;

    // --- What the PC reports if there is no memory
    fault_unsigned: "xx 111 0 01 xx iiiiiiiiiiii nnnnn ttttt", memory, faults;
    fault_signed: "xx 111 0 00 xx 0 iiiiiiiii xx nnnnn ttttt", memory, faults;
    fault_indexed: "xx 111 0 00 xx 1 mmmmm ooo x 10 nnnnn ttttt", memory, faults;
    fault_pair: "xx 101 0 0 xx x iiiiiii uuuuu nnnnn ttttt", memory, faults, absent(is_new);
    fault_literal: "xx 011 0 00 iiiiiiiiiiiiiiiiiii ttttt", literal, faults;
    fault_change: "xx 111 0 00 xx 1 sssss xxxx 00 nnnnn ttttt", aligned, faults;
    fault_exclusive: "xx 001000 x x x sssss x uuuuu nnnnn ttttt", aligned, faults, absent(is_new);
    fault_clear_block: "11010101000 01 011 0111 0100 001 nnnnn", memory, faults, except(has_no_address);

    // --- The system
    hint: "11010101000000110010 xxxx xxx 11111", except(is_special_hint);
    invert_carry: "11010101000000000100 0000 000 11111";
    flags: "110101010 x 0 11 011 0100 0010 000 ttttt / 110101010 x 1 11 011 0100 0010 000 ttttt";
    breakpoint: "11010100 001 00000000 xxxxxxxx 000 00";
    clear_block: "11010101000 01 011 0111 0100 001 nnnnn", memory, except(has_no_address);
    cache_operation: "11010101000 01 011 0111 xxxx 001 nnnnn", memory, except(has_no_address),
        absent(is_new);

    hint_or_barrier: "11010101000 00 011 xxxx xxxx xxx 11111", except(is_special_hint), absent(is_new);
    set_state: "11010101000 00 xxx 0100 xxxx xxx xxxxx", except(is_unclear_carry), absent(is_new);
    system_register: "1101010100 x 11 011 0100 xxxx xxx ttttt", absent(is_new), values(OF_FPCR), fpsr(OF_FPSR);
    float_control: "11010101000 11 011 0100 0100 000 ttttt / 11010101001 11 011 0100 0100 000 ttttt",
        values(OF_FPCR | FZ16);
    // Linux answers for the registers that describe the CPU. macOS does not.
    #[cfg(target_os = "linux")]
    id_register: "1101010100 1 11 000 0000 xxxx xxx ttttt", only_exists, runs(5_000);
    float_status: "11010101000 11 011 0100 0100 001 ttttt / 11010101001 11 011 0100 0100 001 ttttt",
        values(OF_FPSR as u64);

    // --- Several that depend on each other, for the translator. It only works out flags when
    // something reads them, and how it does that depends on who has set them.
    flags_after_add_constant: "xx1 100010 x xxxxxxxxxxxx nnnnn ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / xx0 11010100 sssss xxxx 0x aaaaa mmmmm / xxx 11010000 mmmmm 000000 sssss ddddd
        / xx0 11010100 nnnnn xxxx 0x ddddd ttttt";
    flags_after_small_constant: "xx1 100010 0 0000000000xx nnnnn ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / xx1 100010 0 0000000000xx aaaaa 11111 / xx0 11010100 sssss xxxx 0x aaaaa mmmmm";
    flags_after_add: "xx1 01011 00 0 mmmmm 00000x nnnnn ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / xx0 11010100 sssss xxxx 0x aaaaa mmmmm / xxx 11010000 mmmmm 000000 sssss ddddd
        / xx0 11010100 nnnnn xxxx 0x ddddd ttttt";
    flags_after_logic: "x11 01010 00 x mmmmm 00000x nnnnn ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / xx0 11010100 sssss xxxx 0x aaaaa mmmmm / xxx 11010000 mmmmm 000000 sssss ddddd";
    flags_after_carry: "xx1 01011 00 0 mmmmm 000000 nnnnn ddddd
        / xx1 11010000 uuuuu 000000 ddddd ttttt / xx0 11010100 ttttt xxxx 0x uuuuu aaaaa
        / xx0 11010100 sssss xxxx 0x aaaaa mmmmm / xx1 11010000 uuuuu 000000 mmmmm ddddd
        / xx0 11010100 nnnnn xxxx 0x ddddd ttttt";
    flags_after_condition: "xx1 01011 00 0 mmmmm 000000 nnnnn 11111
        / xx1 11010010 uuuuu xxxx x0 aaaaa 0 xxxx / xx0 11010100 aaaaa xxxx 0x uuuuu ttttt
        / xx1 11010010 ttttt xxxx x0 sssss 0 xxxx / xx0 11010100 ttttt xxxx 0x sssss ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt";
    flags_after_condition_twice: "x11 01010 00 0 mmmmm 000000 nnnnn 11111
        / xx1 11010010 uuuuu xxxx x0 aaaaa 0 xxxx / xx1 11010010 uuuuu xxxx x0 aaaaa 0 xxxx
        / xx1 11010010 uuuuu xxxx x0 aaaaa 0 xxxx / xx0 11010100 aaaaa xxxx 0x uuuuu ttttt
        / xx0 11010100 ttttt xxxx 0x sssss ddddd";
    flags_after_rotation: "xx1 01011 00 0 mmmmm 000000 nnnnn ddddd
        / 101 11010000 xxxxxx 00001 ddddd 0 xxxx / xx0 11010100 uuuuu xxxx 0x ddddd ttttt
        / 11010101000000000100 0000 000 11111 / xx0 11010100 uuuuu xxxx 0x sssss ttttt
        / xx0 11010100 ttttt xxxx 0x sssss aaaaa";
    flags_after_move: "xx1 01011 00 0 mmmmm 000000 nnnnn ddddd
        / 110101010 1 1 11 011 0100 0010 000 ttttt / 110101010 0 1 11 011 0100 0010 000 ddddd
        / xx0 11010100 uuuuu xxxx 0x ddddd ttttt / xx1 11010010 uuuuu xxxx x0 ttttt 0 xxxx
        / 110101010 1 1 11 011 0100 0010 000 aaaaa";
    // `n` would be the address of a jump.
    flags_then_branch: "xx1 01011 00 0 mmmmm 00000x aaaaa ddddd
        / 0101010 0 iiiiiiiiiiiiiiiiiii 0 cccc", jumps;

    // Few registers, so that nearly every instruction needs the result of another one.
    chain_64: "1xx 01010 xx x 000xx xxxxxx 000xx 000xx / 1x0 01011 0x 0 000xx xxxxxx 000xx 000xx
        / 110 100110 1 xxxxxx xxxxxx 000xx 000xx / 100 11011 000 000xx x 000xx 000xx 000xx
        / 111 100101 xx xxxxxxxxxxxxxxxx 000xx / 100 100111 1 0 000xx xxxxxx 000xx 000xx";
    chain_32: "0xx 01010 xx x 000xx 0xxxxx 000xx 000xx / 000 100110 0 0xxxxx 0xxxxx 000xx 000xx
        / 0x0 01011 xx 1 000xx xxx 0xx 000xx 000xx / 000 11010110 000xx 0010xx 000xx 000xx
        / 011 100101 0x xxxxxxxxxxxxxxxx 000xx / 0x0 100010 x xxxxxxxxxxxx 000xx 000xx";
    chain_of_both: "x00 11011 000 000xx x 000xx 000xx 000xx / 001 100110 0 0xxxxx 0xxxxx 000xx 000xx
        / 100 100110 1 xxxxxx xxxxxx 000xx 000xx / x00 11010110 000xx 00001x 000xx 000xx
        / 1x0 01011 00 1 000xx xxx 0xx 000xx 000xx / 0xx 01010 xx x 000xx 0xxxxx 000xx 000xx";
    chain_with_flags: "xx1 01011 00 0 000xx 00000x 000xx 000xx / xx1 11010010 000xx xxxx 00 000xx 0 xxxx
        / 0xx 01010 xx x 000xx 0xxxxx 000xx 000xx / xxx 11010000 000xx 000000 000xx 000xx
        / xx0 11010100 000xx xxxx 0x 000xx 000xx / xx0 11010100 000xx xxxx 0x 000xx 000xx";

    // A load must not see what a later store writes, and the other way around.
    loads_and_stores: "xx 111 0 01 0x 0000000000xx nnnnn ttttt / xx 111 0 01 00 0000000000xx nnnnn sssss
        / xx 111 0 01 0x 0000000000xx nnnnn uuuuu / 1x 111 0 00 0x 0 00000xxxx 00 nnnnn uuuuu
        / xx 111 0 01 00 0000000000xx nnnnn aaaaa / xx 111 0 01 01 0000000000xx nnnnn ddddd", memory;
    stores_and_changes: "zz 111 0 01 00 000000000000 nnnnn sssss / zz 111 0 00 xx 1 aaaaa 0xxx 00 nnnnn ttttt
        / zz 111 0 01 01 000000000000 nnnnn uuuuu / zz 111 0 01 00 000000000000 nnnnn ttttt
        / zz 111 0 00 xx 1 uuuuu 0xxx 00 nnnnn ddddd / zz 111 0 01 01 000000000000 nnnnn aaaaa", aligned;

    // --- Everything, to compare what is undefined. All other classes are parts of these.
    all_with_constant: "xxx 100 xxxxx xxxxx xxxxxx nnnnn ddddd", absent(is_new);
    all_with_registers: "xxx x101 xxxx mmmmm x aaaaa nnnnn ddddd", absent(is_new);
    all_loads: "xxxx 100 xxxx mmmmm x uuuuu nnnnn ttttt", aligned, except(is_literal), absent(is_new);
    all_exceptions: "11010100 xxx iiiiiiiiiiiiiiii xxx xx", except(is_call_or_break);
    all_jumps_to_registers: "1101011 xxxx xxxxx xxxxxx nnnnn xxxxx", jumps, absent(is_new);
    all_jumps_if: "010101 xx iiiiiiiiiiiiiiiiiii x cccc", jumps;
    all_system: "1101010100 x xx xxx xxxx xxxx xxx ttttt", except(is_special_hint),
        except(is_other_register), except(is_cache_operation), except(is_unclear_carry), absent(is_new),
        values(OF_FPCR), fpsr(OF_FPSR);
    all_reserved_jumps: "x11 101 xxxxxxxxxxxxxxxxxxxxxxxxxx";
    all_reserved: "xxx 00 xxx xxxxxxxxxxxxxxxxxxxxxxxx", absent(is_extension);
}
